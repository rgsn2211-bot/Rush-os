import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  getOwnerCapital,
  getCapitalPosition,
  getCapitalOverview,
  getUnclassifiedMovements,
  recordOwnerCapital,
  classifyMovementAsCapital,
  removeOwnerCapital,
  getMoneySummary,
} from "./money";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * What the DATABASE does with owner capital — posts one tagged movement,
 * adopts an existing movement without moving money, refuses to let capital
 * reach the P&L, and reverses the right thing on delete — is proved against a
 * real Postgres in `supabase/tests/owner_capital.sql`.
 *
 * These assert what the SERVICE decides: that the figures come only from what
 * the owner has classified, that nothing is inferred from a movement's wording,
 * and that the BHD a form sends reaches the database as integer fils.
 */

function capitalRow(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "c-1",
    kind: "contribution",
    account: "register",
    amount_fils: 517060,
    occurred_on: "2026-07-01",
    note: null,
    adopted_movement: false,
    created_by: OWNER,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...over,
  };
}

function movementRow(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "m-1",
    direction: "in",
    reason: "Owner injection",
    amount_fils: 517060,
    method: "Cash",
    occurred_on: "2026-07-01",
    affects_pl: false,
    account: "register",
    source_type: null,
    source_id: null,
    note: null,
    created_by: OWNER,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...over,
  };
}

function seed(tables: Record<string, Record<string, unknown>[]> = {}) {
  return makeFakeDb({
    owner_capital_entries: [],
    cash_movements: [],
    account_opening_balances: [],
    ...tables,
  });
}

describe("getOwnerCapital", () => {
  it("maps the adopted flag through, because it decides what delete means", async () => {
    // An entry that adopted a movement must keep it on delete; one that posted
    // its own must take it. If this flag did not survive the read, the page
    // could not warn which is which.
    const entries = await getOwnerCapital(
      db(
        seed({
          owner_capital_entries: [capitalRow({ adopted_movement: true })],
        }),
      ),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].adoptedMovement).toBe(true);
    expect(entries[0].amountFils).toBe(517060);
  });
});

describe("getCapitalPosition", () => {
  it("reports nothing while the shop's own money is still unclassified", async () => {
    // The live database holds 517.060 BHD of injections as manual movements
    // whose only type is the word "Owner injection". This figure counts typed
    // entries, so it reads zero until the owner says otherwise — reclassifying
    // them is a historical correction that needs their approval.
    const p = await getCapitalPosition(
      db(seed({ cash_movements: [movementRow()] })),
    );
    expect(p.netFils).toBe(0);
    expect(p.entryCount).toBe(0);
  });

  it("nets contributions against withdrawals once they are classified", async () => {
    const p = await getCapitalPosition(
      db(
        seed({
          owner_capital_entries: [
            capitalRow({ id: "c-1", amount_fils: 517060 }),
            capitalRow({
              id: "c-2",
              kind: "withdrawal",
              amount_fils: 20000,
              occurred_on: "2026-09-12",
            }),
          ],
        }),
      ),
    );
    expect(p.contributedFils).toBe(517060);
    expect(p.withdrawnFils).toBe(20000);
    expect(p.netFils).toBe(497060);
  });
});

describe("getUnclassifiedMovements", () => {
  it("offers every unlabelled movement, not the ones that sound like capital", async () => {
    // Filtering on the reason text would miss "owner injection" and a typo,
    // and would present a movement the owner never meant as capital as though
    // the software had decided. Requirement 4: one record, one decision.
    const movements = await getUnclassifiedMovements(
      db(
        seed({
          cash_movements: [
            movementRow({ id: "m-1", reason: "Owner injection" }),
            movementRow({ id: "m-2", reason: "my money", amount_fils: 1000 }),
            movementRow({
              id: "m-3",
              reason: "Deposit from register",
              direction: "out",
            }),
          ],
        }),
      ),
    );
    expect(movements.map((m) => m.id).sort()).toEqual(["m-1", "m-2", "m-3"]);
  });

  it("leaves out movements another record already owns", async () => {
    // A tagged movement belongs to an expense, a purchase payment, a
    // settlement or a transfer. Adopting it would leave that record pointing
    // at a movement that no longer points back, and the database refuses it
    // anyway — so it should not be offered.
    const movements = await getUnclassifiedMovements(
      db(
        seed({
          cash_movements: [
            movementRow({ id: "m-1" }),
            movementRow({
              id: "m-2",
              source_type: "expense",
              source_id: "e-1",
            }),
            movementRow({
              id: "m-3",
              source_type: "owner_capital",
              source_id: "c-1",
            }),
          ],
        }),
      ),
    );
    expect(movements.map((m) => m.id)).toEqual(["m-1"]);
  });

  it("leaves out a movement marked as affecting profit", async () => {
    // Classifying one is refused rather than silently cleared: the figure is
    // already in a profit report the owner has read. Offering it would be
    // offering an action that cannot succeed.
    const movements = await getUnclassifiedMovements(
      db(
        seed({
          cash_movements: [
            movementRow({ id: "m-1" }),
            movementRow({ id: "m-2", affects_pl: true }),
          ],
        }),
      ),
    );
    expect(movements.map((m) => m.id)).toEqual(["m-1"]);
  });
});

describe("recordOwnerCapital", () => {
  it("goes through the atomic function, as integer fils", async () => {
    const f = seed();
    await recordOwnerCapital(
      db(f),
      {
        kind: "withdrawal",
        account: "register",
        amountBhd: 20,
        occurredOn: "2026-09-12",
        note: "boss draw",
      },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "record_owner_capital");
    expect(call, "entry and movement must land together").toBeTruthy();
    expect(call!.args.p_kind).toBe("withdrawal");
    expect(call!.args.p_amount_fils).toBe(20000);
    expect(call!.args.p_occurred_on).toBe("2026-09-12");
    expect(call!.args.p_note).toBe("boss draw");
  });

  it("sends a fractional amount as whole fils", async () => {
    const f = seed();
    await recordOwnerCapital(
      db(f),
      {
        kind: "contribution",
        account: "bank",
        amountBhd: 517.06,
        occurredOn: "2026-07-01",
      },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "record_owner_capital")!;
    expect(call.args.p_amount_fils).toBe(517060);
    expect(Number.isInteger(call.args.p_amount_fils)).toBe(true);
    expect(call.args.p_note).toBeNull();
  });
});

describe("classifyMovementAsCapital", () => {
  it("sends the movement and a note, and nothing else", async () => {
    // No kind, amount, account or date: all four are read off the movement in
    // the database, so the label is incapable of describing something other
    // than the money it points at.
    const f = seed({ cash_movements: [movementRow()] });
    await classifyMovementAsCapital(
      db(f),
      "m-1",
      { note: "was always owner money" },
      OWNER,
    );
    const call = f.rpcCalls.find(
      (c) => c.fn === "classify_cash_movement_as_capital",
    );
    expect(call).toBeTruthy();
    expect(Object.keys(call!.args).sort()).toEqual([
      "p_actor",
      "p_movement_id",
      "p_note",
    ]);
    expect(call!.args.p_movement_id).toBe("m-1");
    expect(call!.args.p_note).toBe("was always owner money");
  });

  it("posts no cash movement of its own", async () => {
    // The money moved on the day it moved and is already in every balance and
    // every closed month. A second movement would double it.
    const f = seed({ cash_movements: [movementRow()] });
    await classifyMovementAsCapital(db(f), "m-1", {}, OWNER);
    expect(
      f.rpcCalls.filter((c) => c.fn === "record_owner_capital"),
    ).toHaveLength(0);
    expect(f.tables.cash_movements).toHaveLength(1);
  });
});

describe("removeOwnerCapital", () => {
  it("goes through the function that knows what to reverse", async () => {
    // Whether the movement goes with the entry depends on how the entry got
    // it, and only the database row knows. Deleting the movement from here
    // would destroy a genuine recorded payment for an adopted entry — the way
    // the 20.000 BHD withdrawal lost its ledger entry.
    const f = seed();
    await removeOwnerCapital(db(f), "c-1");
    const call = f.rpcCalls.find((c) => c.fn === "delete_owner_capital");
    expect(call).toBeTruthy();
    expect(call!.args.p_id).toBe("c-1");
    expect(
      f.rpcCalls.some((c) => c.fn === "delete_cash_movement"),
    ).toBe(false);
  });
});

describe("getCapitalOverview", () => {
  it("joins what was put in to what the accounts hold", async () => {
    // The question the Money page could not answer. 497.060 put in, −288.836
    // on hand: 785.896 BHD has left the accounts.
    const o = await getCapitalOverview(
      db(
        seed({
          owner_capital_entries: [
            capitalRow({ id: "c-1", amount_fils: 517060 }),
            capitalRow({
              id: "c-2",
              kind: "withdrawal",
              amount_fils: 20000,
            }),
          ],
          cash_movements: [
            movementRow({ id: "m-1", direction: "out", amount_fils: 288836 }),
          ],
        }),
      ),
    );
    expect(o.position.netFils).toBe(497060);
    expect(o.totalMoneyFils).toBe(-288836);
    expect(o.fundingGapFils).toBe(785896);
  });

  it("includes an opening balance in the gap", async () => {
    // Money that was already in the account is not money trading brought in.
    const o = await getCapitalOverview(
      db(
        seed({
          owner_capital_entries: [capitalRow({ amount_fils: 100000 })],
          account_opening_balances: [
            {
              id: "o-1",
              account: "register",
              effective_on: "2026-06-01",
              amount_fils: 50000,
              note: null,
              created_by: OWNER,
              created_at: "2026-06-01T00:00:00Z",
              updated_at: "2026-06-01T00:00:00Z",
            },
          ],
          cash_movements: [
            movementRow({ id: "m-1", direction: "in", amount_fils: 120000 }),
          ],
        }),
      ),
    );
    expect(o.openingBalanceFils).toBe(50000);
    expect(o.fundingGapFils).toBe(30000);
  });
});

describe("getMoneySummary", () => {
  it("carries net capital, so the overview can say where the money came from", async () => {
    const summary = await getMoneySummary(
      db(
        seed({
          owner_capital_entries: [
            capitalRow({ id: "c-1", amount_fils: 517060 }),
            capitalRow({
              id: "c-2",
              kind: "withdrawal",
              amount_fils: 20000,
            }),
          ],
          purchases: [],
          expenses: [],
        }),
      ),
    );
    expect(summary.netCapitalFils).toBe(497060);
  });
});
