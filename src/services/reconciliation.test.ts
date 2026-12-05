import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  getReconciliationWorksheet,
  getBankReconciliations,
  completeReconciliation,
  unclearMovement,
  removeReconciliation,
} from "./money";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * What the DATABASE does — clearing the marks and the sign-off in one
 * transaction, refusing a movement from the other account or one the statement
 * cannot have shown, clearing none of a batch that has a bad id, keeping the
 * marks when a sign-off is removed — is proved against a real Postgres in
 * `supabase/tests/bank_reconciliation.sql`.
 *
 * These assert what the SERVICE decides: that the date comes from the caller
 * and not the clock, that drift is measured at the sign-off's own date, and
 * that nothing here posts a cash movement.
 */

function mvRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "m-1",
    direction: "out",
    reason: "Payment",
    amount_fils: 10000,
    method: "Bank transfer",
    occurred_on: "2026-09-10",
    affects_pl: false,
    account: "bank",
    source_type: null,
    source_id: null,
    cleared_on: null,
    note: null,
    created_by: OWNER,
    created_at: "2026-09-10T00:00:00Z",
    updated_at: "2026-09-10T00:00:00Z",
    ...over,
  };
}

function reconRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "r-1",
    account: "bank",
    as_of: "2026-09-17",
    statement_balance_fils: 420000,
    book_balance_fils: 591771,
    cleared_balance_fils: 420000,
    unexplained_fils: 0,
    note: "old brazil beans bill",
    created_by: OWNER,
    created_at: "2026-09-17T00:00:00Z",
    updated_at: "2026-09-17T00:00:00Z",
    ...over,
  };
}

function seed(tables: Record<string, Record<string, unknown>[]> = {}) {
  return makeFakeDb({
    cash_movements: [],
    bank_reconciliations: [],
    ...tables,
  });
}

describe("getReconciliationWorksheet", () => {
  it("answers for the date it is given, not for today", async () => {
    // A September statement has to be measured against September. Reading the
    // clock here would report every movement since as something the bank
    // failed to show — the bug B2-6 fixed for the balance check, which would
    // be worse here because it would send the owner hunting for it.
    const w = await getReconciliationWorksheet(
      db(
        seed({
          cash_movements: [
            mvRow({ id: "sep", amount_fils: 10000, occurred_on: "2026-09-16" }),
            mvRow({ id: "oct", amount_fils: 99000, occurred_on: "2026-10-02" }),
          ],
        }),
      ),
      "bank",
      "2026-09-17",
    );
    expect(w.asOf).toBe("2026-09-17");
    expect(w.bookBalanceFils).toBe(-10000);
    expect(w.outstanding.map((m) => m.id)).toEqual(["sep"]);
  });

  it("separates what the bank confirmed from what is still waiting", async () => {
    const w = await getReconciliationWorksheet(
      db(
        seed({
          cash_movements: [
            mvRow({
              id: "seen",
              direction: "in",
              amount_fils: 500000,
              cleared_on: "2026-09-17",
            }),
            mvRow({ id: "waiting", amount_fils: 45000 }),
          ],
        }),
      ),
      "bank",
      "2026-09-17",
    );
    expect(w.clearedBalanceFils).toBe(500000);
    expect(w.cleared.map((m) => m.id)).toEqual(["seen"]);
    expect(w.outstandingNetFils).toBe(-45000);
    expect(w.bookBalanceFils - w.clearedBalanceFils).toBe(w.outstandingNetFils);
  });

  it("reports no drift when the last sign-off still holds", async () => {
    // The sign-off says the books read 591,771 and the bank had confirmed
    // 420,000 on that date, and the ledger says the same: one cleared receipt
    // of 420,000 and one outstanding payment of 171,771 the other way… which
    // nets to 248,229, so the fixture is built to reproduce the stored pair
    // exactly rather than by coincidence.
    const w = await getReconciliationWorksheet(
      db(
        seed({
          bank_reconciliations: [reconRow()],
          cash_movements: [
            mvRow({
              id: "seen",
              direction: "in",
              amount_fils: 420000,
              occurred_on: "2026-09-01",
              cleared_on: "2026-09-17",
            }),
            mvRow({
              id: "waiting",
              direction: "in",
              amount_fils: 171771,
              occurred_on: "2026-09-05",
            }),
          ],
        }),
      ),
      "bank",
      "2026-09-17",
    );
    expect(w.bookBalanceFils).toBe(591771);
    expect(w.clearedBalanceFils).toBe(420000);
    expect(w.drift).toBeNull();
  });

  it("reports drift when a movement has been entered behind the sign-off", async () => {
    // Backdated before the statement date, after it was signed off. The
    // conclusion rests on a book balance that has since changed, and saying so
    // is the point — recomputing it quietly would erase the fact.
    const w = await getReconciliationWorksheet(
      db(
        seed({
          bank_reconciliations: [reconRow()],
          cash_movements: [
            mvRow({
              id: "seen",
              direction: "in",
              amount_fils: 420000,
              occurred_on: "2026-09-01",
              cleared_on: "2026-09-17",
            }),
            mvRow({
              id: "waiting",
              direction: "in",
              amount_fils: 171771,
              occurred_on: "2026-09-05",
            }),
            mvRow({
              id: "backdated",
              amount_fils: 50000,
              occurred_on: "2026-09-12",
            }),
          ],
        }),
      ),
      "bank",
      "2026-09-17",
    );
    expect(w.drift).toEqual({ bookDeltaFils: -50000, clearedDeltaFils: 0 });
  });

  it("measures drift at the sign-off's own date, not at the date being viewed", async () => {
    // The question is whether THAT conclusion still holds. Comparing it with a
    // later date's figures would report a difference every time anything
    // happened afterwards, and the warning would mean nothing.
    const movements = [
      mvRow({
        id: "a",
        direction: "in",
        amount_fils: 591771,
        occurred_on: "2026-09-01",
        cleared_on: "2026-09-17",
      }),
      mvRow({
        id: "later",
        amount_fils: 250000,
        occurred_on: "2026-11-20",
      }),
    ];
    const w = await getReconciliationWorksheet(
      db(
        seed({
          bank_reconciliations: [
            reconRow({ cleared_balance_fils: 591771 }),
          ],
          cash_movements: movements,
        }),
      ),
      "bank",
      "2026-12-01",
    );
    // November's 250.000 moves the December book balance but not September's,
    // so it must not count as drift against the September sign-off.
    expect(w.bookBalanceFils).toBe(591771 - 250000);
    expect(w.drift).toBeNull();
  });

  it("has no drift to report when nothing has been reconciled yet", async () => {
    const w = await getReconciliationWorksheet(
      db(seed({ cash_movements: [mvRow()] })),
      "bank",
      "2026-09-17",
    );
    expect(w.last).toBeNull();
    expect(w.drift).toBeNull();
  });

  it("looks at the chosen account's own last sign-off", async () => {
    const w = await getReconciliationWorksheet(
      db(
        seed({
          bank_reconciliations: [
            reconRow({ id: "r-bank", account: "bank" }),
            reconRow({ id: "r-reg", account: "register" }),
          ],
        }),
      ),
      "register",
      "2026-09-17",
    );
    expect(w.last?.id).toBe("r-reg");
  });
});

describe("completeReconciliation", () => {
  it("goes through the atomic function, as integer fils", async () => {
    // The marks and the sign-off have to land together: a sign-off whose
    // cleared balance the movements do not support would be measured against
    // by the next reconciliation.
    const f = seed();
    await completeReconciliation(
      db(f),
      {
        account: "bank",
        asOf: "2026-09-17",
        statementBalanceBhd: 420,
        clearMovementIds: ["m-1", "m-2"],
        note: "September statement",
      },
      OWNER,
    );
    const call = f.rpcCalls.find(
      (c) => c.fn === "complete_bank_reconciliation",
    );
    expect(call).toBeTruthy();
    expect(call!.args.p_statement_balance_fils).toBe(420000);
    expect(call!.args.p_as_of).toBe("2026-09-17");
    expect(call!.args.p_clear_movement_ids).toEqual(["m-1", "m-2"]);
  });

  it("sends a negative statement balance through unchanged", async () => {
    // An overdrawn account is a real statement, and the live bank account is
    // overdrawn. Clamping it at zero would make every reconciliation of it
    // report a gap the size of the overdraft.
    const f = seed();
    await completeReconciliation(
      db(f),
      {
        account: "bank",
        asOf: "2026-12-01",
        statementBalanceBhd: -346.907,
        clearMovementIds: [],
      },
      OWNER,
    );
    const call = f.rpcCalls.find(
      (c) => c.fn === "complete_bank_reconciliation",
    )!;
    expect(call.args.p_statement_balance_fils).toBe(-346907);
  });

  it("posts no cash movement", async () => {
    // The point of the feature. Absorbing the residue is what the balance
    // check already does, and doing it here would make the two the same thing.
    const f = seed({ cash_movements: [mvRow()] });
    await completeReconciliation(
      db(f),
      {
        account: "bank",
        asOf: "2026-09-17",
        statementBalanceBhd: 420,
        clearMovementIds: [],
      },
      OWNER,
    );
    expect(f.tables.cash_movements).toHaveLength(1);
    expect(
      f.rpcCalls.some((c) => c.fn === "record_balance_check"),
    ).toBe(false);
  });
});

describe("unclearMovement and removeReconciliation", () => {
  it("un-ticks one movement through its own function", async () => {
    const f = seed();
    await unclearMovement(db(f), "m-1");
    const call = f.rpcCalls.find((c) => c.fn === "unclear_cash_movement");
    expect(call!.args.p_movement_id).toBe("m-1");
  });

  it("removes a sign-off without touching the clearing marks", async () => {
    // The marks record what the bank showed. Un-clearing them because the
    // conclusion was withdrawn would throw away the work, not the conclusion.
    const f = seed({ cash_movements: [mvRow({ cleared_on: "2026-09-17" })] });
    await removeReconciliation(db(f), "r-1");
    const call = f.rpcCalls.find((c) => c.fn === "delete_bank_reconciliation");
    expect(call!.args.p_id).toBe("r-1");
    expect(
      f.rpcCalls.some((c) => c.fn === "unclear_cash_movement"),
    ).toBe(false);
    expect(f.tables.cash_movements[0].cleared_on).toBe("2026-09-17");
  });
});

describe("getBankReconciliations", () => {
  it("reports what each sign-off left unexplained", async () => {
    // The live pair: 2,328 on 2026-08-06 with no explanation at all, and
    // 171,771 on 2026-09-17 against a note naming a 170,000 bill. Together
    // they are the whole of the Profit report's "other P&L" line.
    const all = await getBankReconciliations(
      db(
        seed({
          bank_reconciliations: [
            reconRow({
              id: "r-aug",
              as_of: "2026-08-06",
              unexplained_fils: -2328,
              note: "end of july check",
            }),
            reconRow({ id: "r-sep", unexplained_fils: -171771 }),
          ],
        }),
      ),
    );
    const total = all.reduce((sum, r) => sum + r.unexplainedFils, 0);
    expect(total).toBe(-174099);
  });
});
