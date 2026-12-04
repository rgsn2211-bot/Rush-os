import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  removeCashMovement,
  transferToBank,
  removeCashTransfer,
  TRANSFER_SOURCE_TYPE,
} from "./money";
import {
  getBankBalance,
  getRegisterBalance,
  listCashMovements,
} from "@/repositories/cash-movements";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

function movement(over: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    direction: "in",
    reason: "seed",
    amount_fils: 100000,
    method: "Cash",
    occurred_on: "2026-07-01",
    affects_pl: false,
    account: "register",
    source_type: null,
    source_id: null,
    ...over,
  };
}

describe("removeCashMovement — source-linked movements are protected", () => {
  it("deletes a manual movement, which is what the Cash Log is for", async () => {
    const manual = movement({ reason: "Owner injection" });
    const f = makeFakeDb({ cash_movements: [manual] });

    await removeCashMovement(db(f), manual.id as string);

    expect(await listCashMovements(db(f))).toHaveLength(0);
  });

  it.each([
    ["expense", "recorded expense"],
    ["purchase_payment", "purchase payment"],
    ["register_cash_out", "register cash-out"],
    ["daily_closing", "daily closing"],
    ["settlement", "settlement"],
    ["settlement_payout", "settlement payout"],
    ["settlement_reconcile", "settlement reconciliation"],
    ["balance_adjustment", "balance check"],
    [TRANSFER_SOURCE_TYPE, "register-to-bank transfer"],
  ])(
    "refuses to delete a movement posted by %s, and says which record owns it",
    async (sourceType, description) => {
      // This is how the 20.000 BHD cash-out's movement went missing: the Cash
      // Log deleted any movement by id, leaving the cash-out record saying money
      // had left the register when no movement remained to prove it.
      const linked = movement({
        source_type: sourceType,
        source_id: crypto.randomUUID(),
      });
      const f = makeFakeDb({ cash_movements: [linked] });

      await expect(
        removeCashMovement(db(f), linked.id as string),
      ).rejects.toThrow(description);

      // And nothing was deleted.
      expect(await listCashMovements(db(f))).toHaveLength(1);
      expect(await getRegisterBalance(db(f))).toBe(100000);
    },
  );

  it("refuses a movement whose source type it does not recognise", async () => {
    // A source type added later must still be protected by default. Failing
    // open here would quietly reopen the hole for every new source.
    const linked = movement({
      source_type: "some_future_source",
      source_id: crypto.randomUUID(),
    });
    const f = makeFakeDb({ cash_movements: [linked] });

    await expect(
      removeCashMovement(db(f), linked.id as string),
    ).rejects.toThrow(/cannot be deleted/i);
    expect(await listCashMovements(db(f))).toHaveLength(1);
  });

  it("reports a movement that does not exist rather than succeeding silently", async () => {
    const f = makeFakeDb({ cash_movements: [] });
    await expect(
      removeCashMovement(db(f), crypto.randomUUID()),
    ).rejects.toThrow(/not found/i);
  });
});

describe("transferToBank — one transaction, not two inserts", () => {
  /**
   * The two legs now post inside a plpgsql function, so what the DATABASE does
   * is asserted in `supabase/tests/cash_transfer.sql` (both legs or neither, one
   * shared id, exactly two legs, RLS still applied). Re-implementing that here
   * would test a TypeScript copy of logic production never runs.
   *
   * What is left to assert here is what the SERVICE decided: that it asks for
   * one atomic transfer, with the amount converted to fils, and hands back the
   * transfer id.
   */
  it("asks the database for one atomic transfer, in fils", async () => {
    const f = makeFakeDb({ cash_movements: [] });
    f.returnRpc("transfer_register_to_bank", "transfer-1");

    const id = await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05", note: "evening deposit" },
      OWNER,
    );

    expect(id).toBe("transfer-1");
    expect(f.rpcCalls).toHaveLength(1);
    expect(f.rpcCalls[0]).toEqual({
      fn: "transfer_register_to_bank",
      args: {
        p_amount_fils: 20000, // 20 BHD, never 20
        p_occurred_on: "2026-07-05",
        p_note: "evening deposit",
        p_actor: OWNER,
      },
    });
  });

  it("posts nothing through the table API, so no leg can go in alone", async () => {
    const f = makeFakeDb({ cash_movements: [movement({ amount_fils: 50000 })] });

    await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05" },
      OWNER,
    );

    // The old two-insert path is gone. If this ever fails, someone has put a
    // leg back on the PostgREST path, where it can commit without its partner.
    expect(await listCashMovements(db(f))).toHaveLength(1);
  });

  it("surfaces a refused transfer instead of reporting success", async () => {
    const f = makeFakeDb({ cash_movements: [] });
    f.failRpc("transfer_register_to_bank", "A transfer must be more than zero");

    await expect(
      transferToBank(db(f), { amountBhd: 0, occurredOn: "2026-07-05" }, OWNER),
    ).rejects.toThrow(/more than zero/);
  });
});

describe("removeCashTransfer — the only way to undo a deposit", () => {
  /** Two legs as the database function leaves them. */
  const transferLegs = (transferId: string) => [
    movement({
      direction: "out",
      account: "register",
      amount_fils: 20000,
      reason: "Deposit to bank",
      source_type: TRANSFER_SOURCE_TYPE,
      source_id: transferId,
    }),
    movement({
      direction: "in",
      account: "bank",
      amount_fils: 20000,
      reason: "Deposit from register",
      source_type: TRANSFER_SOURCE_TYPE,
      source_id: transferId,
    }),
  ];

  it("removes both legs together", async () => {
    const transferId = crypto.randomUUID();
    const f = makeFakeDb({
      cash_movements: [
        movement({ amount_fils: 50000 }),
        ...transferLegs(transferId),
      ],
    });

    expect(await getRegisterBalance(db(f))).toBe(30000);
    expect(await getBankBalance(db(f))).toBe(20000);

    await removeCashTransfer(db(f), transferId);

    // Both gone, so the two accounts cannot be left disagreeing.
    expect(await listCashMovements(db(f))).toHaveLength(1);
    expect(await getRegisterBalance(db(f))).toBe(50000);
    expect(await getBankBalance(db(f))).toBe(0);
  });

  it("reports an unknown transfer instead of deleting nothing quietly", async () => {
    const f = makeFakeDb({ cash_movements: [] });
    await expect(
      removeCashTransfer(db(f), crypto.randomUUID()),
    ).rejects.toThrow(/not found/i);
  });
});
