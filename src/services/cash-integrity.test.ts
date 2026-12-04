import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  makeFakeDb,
  type FakeDb,
  type Row,
} from "@/test-stubs/fake-supabase";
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

describe("transferToBank — the two legs are one thing", () => {
  it("moves money between the accounts without changing the total", async () => {
    const f = makeFakeDb({ cash_movements: [movement({ amount_fils: 50000 })] });

    await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05" },
      OWNER,
    );

    expect(await getRegisterBalance(db(f))).toBe(30000);
    expect(await getBankBalance(db(f))).toBe(20000);
    // Total money on hand is unchanged — a deposit is not income.
    expect(
      (await getRegisterBalance(db(f))) + (await getBankBalance(db(f))),
    ).toBe(50000);
  });

  it("tags both legs with one shared transfer id", async () => {
    const f = makeFakeDb({ cash_movements: [] });

    await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05" },
      OWNER,
    );

    const legs = await listCashMovements(db(f));
    expect(legs).toHaveLength(2);
    for (const leg of legs) {
      expect(leg.sourceType).toBe(TRANSFER_SOURCE_TYPE);
      expect(leg.affectsPl).toBe(false); // a deposit is not a P&L event
    }
    // One id, so neither leg can be orphaned without the other being findable.
    expect(new Set(legs.map((l) => l.sourceId)).size).toBe(1);
    expect(legs[0].sourceId).toBeTruthy();
  });

  it("gives each transfer its own id, so two deposits never merge", async () => {
    const f = makeFakeDb({ cash_movements: [] });

    await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05" },
      OWNER,
    );
    await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05" },
      OWNER,
    );

    const ids = new Set(
      (await listCashMovements(db(f))).map((l) => l.sourceId),
    );
    // Two genuine deposits of identical value and date are two transfers, not
    // one duplicate — the same lesson the 24.565 BHD payout pair taught.
    expect(ids.size).toBe(2);
  });

  it("leaves no half transfer when the second leg fails", async () => {
    const f = makeFakeDb({ cash_movements: [movement({ amount_fils: 50000 })] });

    // Fail the bank leg only. A half transfer destroys money on paper: cash out
    // of the register that never arrives anywhere.
    const realFrom = f.from.bind(f);
    let inserts = 0;
    vi.spyOn(f, "from").mockImplementation((table: string) => {
      const q = realFrom(table);
      if (table !== "cash_movements") return q;
      const realInsert = q.insert.bind(q);
      q.insert = (rows: Row | Row[]) => {
        inserts += 1;
        if (inserts === 2) throw new Error("bank leg failed");
        return realInsert(rows);
      };
      return q;
    });

    await expect(
      transferToBank(
        db(f),
        { amountBhd: 20, occurredOn: "2026-07-05" },
        OWNER,
      ),
    ).rejects.toThrow("bank leg failed");

    vi.restoreAllMocks();

    // The register leg was compensated away, so the ledger is back where it was.
    expect(await listCashMovements(db(f))).toHaveLength(1);
    expect(await getRegisterBalance(db(f))).toBe(50000);
    expect(await getBankBalance(db(f))).toBe(0);
  });
});

describe("removeCashTransfer — the only way to undo a deposit", () => {
  it("removes both legs together", async () => {
    const f = makeFakeDb({ cash_movements: [movement({ amount_fils: 50000 })] });
    await transferToBank(
      db(f),
      { amountBhd: 20, occurredOn: "2026-07-05" },
      OWNER,
    );

    const transferId = (await listCashMovements(db(f))).find(
      (m) => m.sourceType === TRANSFER_SOURCE_TYPE,
    )?.sourceId;
    expect(transferId).toBeTruthy();

    await removeCashTransfer(db(f), transferId as string);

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
