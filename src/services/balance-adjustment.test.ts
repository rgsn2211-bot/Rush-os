import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  recordBalanceAdjustment,
  removeBalanceAdjustment,
  getAccountBalance,
} from "./money";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

function movement(over: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    direction: "in",
    reason: "seed",
    amount_fils: 100000,
    method: "Bank transfer",
    occurred_on: "2026-07-01",
    affects_pl: false,
    account: "bank",
    source_type: null,
    source_id: null,
    ...over,
  };
}

/** A check row as `record_balance_check` leaves it, for the read-back. */
function checkRow(over: Record<string, unknown> = {}) {
  return {
    id: "check-1",
    account: "bank",
    expected_fils: 100000,
    actual_fils: 87500,
    diff_fils: -12500,
    note: null,
    occurred_on: "2026-07-31",
    created_by: OWNER,
    created_at: "2026-07-31T10:00:00Z",
    ...over,
  };
}

describe("recordBalanceAdjustment — one transaction, and the database computes the expectation", () => {
  /**
   * The check row and its cash movement now post inside
   * `record_balance_check`, so what the DATABASE does — the expectation being
   * the ledger balance as of `occurred_on`, a zero difference posting nothing,
   * the two accounts staying isolated, a delete reversing both together — is
   * asserted in `supabase/tests/balance_check.sql`.
   *
   * What is left to assert here is what the SERVICE decided: that it asks for
   * one atomic check, converts the counted amount to fils, and above all does
   * NOT compute the expected figure itself.
   */
  it("asks for one atomic check, in fils, and passes no expectation of its own", async () => {
    // Books say 100.000 BHD in the bank; the owner counted 87.500.
    const f = makeFakeDb({
      cash_movements: [movement()],
      balance_adjustments: [checkRow()],
    });
    f.returnRpc("record_balance_check", "check-1");

    await recordBalanceAdjustment(
      db(f),
      {
        account: "bank",
        actualBhd: 87.5,
        occurredOn: "2026-07-31",
        affectsPl: true,
      },
      OWNER,
    );

    expect(f.rpcCalls).toHaveLength(1);
    expect(f.rpcCalls[0]).toEqual({
      fn: "record_balance_check",
      args: {
        p_account: "bank",
        p_occurred_on: "2026-07-31",
        p_actual_fils: 87500, // 87.5 BHD, never 87.5
        p_affects_pl: true,
        p_note: null,
        p_actor: OWNER,
      },
    });

    // No `p_expected_fils`. The expectation is a sum of the ledger read inside
    // the same transaction that writes the check; computing it out here is how
    // a movement posted in between left a stored expectation that was never
    // true, and how a backdated count got measured against today's books.
    expect(f.rpcCalls[0].args).not.toHaveProperty("p_expected_fils");
  });

  it("reports the figures the database recorded, not figures of its own", async () => {
    // The read-back is what the owner sees. It has to be the stored row,
    // because only the database knows which expectation was actually used.
    const f = makeFakeDb({
      cash_movements: [movement()],
      balance_adjustments: [checkRow()],
    });
    f.returnRpc("record_balance_check", "check-1");

    const adj = await recordBalanceAdjustment(
      db(f),
      {
        account: "bank",
        actualBhd: 87.5,
        occurredOn: "2026-07-31",
        affectsPl: true,
      },
      OWNER,
    );

    expect(adj.id).toBe("check-1");
    expect(adj.expectedFils).toBe(100000);
    expect(adj.actualFils).toBe(87500);
    expect(adj.diffFils).toBe(-12500);
    expect(adj.occurredOn).toBe("2026-07-31");
  });

  it("posts nothing through the table API, so the check and its movement cannot split", async () => {
    const f = makeFakeDb({
      cash_movements: [movement()],
      balance_adjustments: [checkRow()],
    });
    f.returnRpc("record_balance_check", "check-1");

    await recordBalanceAdjustment(
      db(f),
      { account: "bank", actualBhd: 87.5, occurredOn: "2026-07-31", affectsPl: true },
      OWNER,
    );

    // Only the seed. If this ever fails, someone has put the insert back on the
    // PostgREST path, where the check can commit without its movement.
    expect(f.tables.cash_movements).toHaveLength(1);
    expect(f.tables.balance_adjustments).toHaveLength(1); // the seeded read-back
  });

  it("surfaces a refused check instead of reporting success", async () => {
    const f = makeFakeDb({ cash_movements: [], balance_adjustments: [] });
    f.failRpc("record_balance_check", "A counted balance cannot be negative");

    await expect(
      recordBalanceAdjustment(
        db(f),
        { account: "bank", actualBhd: -1, occurredOn: "2026-07-31", affectsPl: true },
        OWNER,
      ),
    ).rejects.toThrow(/cannot be negative/);
  });

  it("reports a check it cannot read back rather than returning an empty one", async () => {
    // The rpc returned an id, so the row exists; failing to read it back means
    // something is wrong with the read, and inventing figures would be worse.
    const f = makeFakeDb({ cash_movements: [], balance_adjustments: [] });
    f.returnRpc("record_balance_check", "check-1");

    await expect(
      recordBalanceAdjustment(
        db(f),
        { account: "bank", actualBhd: 87.5, occurredOn: "2026-07-31", affectsPl: true },
        OWNER,
      ),
    ).rejects.toThrow(/not found/i);
  });
});

describe("removeBalanceAdjustment — the check and its reversal go together", () => {
  it("asks the database to delete both, and deletes nothing itself", async () => {
    const f = makeFakeDb({
      cash_movements: [movement()],
      balance_adjustments: [checkRow()],
    });

    await removeBalanceAdjustment(db(f), "check-1");

    expect(f.rpcCalls).toEqual([
      { fn: "delete_balance_check", args: { p_id: "check-1" } },
    ]);
    // Not deleted here: a table delete of one and an rpc for the other is the
    // half-applied state this replaced.
    expect(f.tables.balance_adjustments).toHaveLength(1);
    expect(f.tables.cash_movements).toHaveLength(1);
  });

  it("surfaces an unknown check instead of succeeding silently", async () => {
    const f = makeFakeDb({ cash_movements: [], balance_adjustments: [] });
    f.failRpc("delete_balance_check", "Adjustment not found");

    await expect(
      removeBalanceAdjustment(db(f), crypto.randomUUID()),
    ).rejects.toThrow(/not found/i);
  });
});

describe("getAccountBalance — what the form shows the owner before they confirm", () => {
  /**
   * The form's preview has to be the same figure the check will be measured
   * against, or the owner confirms one number and the ledger records a
   * difference against another. This is the app-side half of the dated fix.
   */
  const ledger = [
    movement({ account: "register", method: "Cash", amount_fils: 30000, occurred_on: "2026-07-01" }),
    movement({ account: "register", method: "Cash", amount_fils: 5000, occurred_on: "2026-07-15" }),
    movement({
      account: "register",
      method: "Cash",
      direction: "out",
      amount_fils: 2000,
      occurred_on: "2026-08-02",
    }),
    movement({ account: "bank", amount_fils: 100000, occurred_on: "2026-07-01" }),
  ];

  it("gives the balance as of a date, not the all-time balance", async () => {
    const f = makeFakeDb({ cash_movements: ledger });

    // 30.000 + 5.000 in by 31 July. The 2.000 out on 2 August is not yet.
    expect(await getAccountBalance(db(f), "register", "2026-07-31")).toBe(35000);
    // All-time, for contrast — the figure a backdated check used to be
    // measured against.
    expect(await getAccountBalance(db(f), "register")).toBe(33000);
  });

  it("counts movements dated on the check's own day", async () => {
    const f = makeFakeDb({ cash_movements: ledger });
    // Inclusive: a count taken at close of business includes that day's trade.
    expect(await getAccountBalance(db(f), "register", "2026-07-15")).toBe(35000);
    expect(await getAccountBalance(db(f), "register", "2026-07-14")).toBe(30000);
  });

  it("keeps the two accounts apart", async () => {
    const f = makeFakeDb({ cash_movements: ledger });
    expect(await getAccountBalance(db(f), "bank", "2026-07-31")).toBe(100000);
    expect(await getAccountBalance(db(f), "bank")).toBe(100000);
  });

  it("reads zero for a date before any movement, rather than failing", async () => {
    const f = makeFakeDb({ cash_movements: ledger });
    expect(await getAccountBalance(db(f), "register", "2026-06-30")).toBe(0);
  });
});
