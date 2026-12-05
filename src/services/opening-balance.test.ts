import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  getOpeningBalances,
  setOpeningBalance,
  removeOpeningBalance,
} from "./money";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * What the DATABASE does with an opening balance — posts one tagged movement,
 * replaces rather than stacks, reaches every balance path, reverses exactly —
 * is proved against a real Postgres in `supabase/tests/opening_balance.sql`.
 *
 * These assert what the SERVICE decides: that both accounts are always
 * answered for, and that the signed BHD figure reaches the database as fils.
 */
function seed(rows: Record<string, unknown>[] = []) {
  return makeFakeDb({ account_opening_balances: rows });
}

describe("getOpeningBalances", () => {
  it("answers for both accounts even when neither has one", async () => {
    // An empty list and a failed query look the same to a UI. Naming both
    // accounts lets the page say "none recorded" as a fact.
    const o = await getOpeningBalances(db(seed()));
    expect(o).toEqual({ register: null, bank: null });
  });

  it("puts each account's own balance under its own key", async () => {
    const o = await getOpeningBalances(
      db(
        seed([
          {
            id: "o-1",
            account: "bank",
            effective_on: "2026-06-01",
            amount_fils: -12000,
            note: "opened overdrawn",
            created_by: OWNER,
            created_at: "2026-06-01T00:00:00Z",
            updated_at: "2026-06-01T00:00:00Z",
          },
        ]),
      ),
    );
    expect(o.register).toBeNull();
    expect(o.bank?.amountFils).toBe(-12000);
  });
});

describe("setOpeningBalance", () => {
  it("sends the amount as integer fils, keeping the sign", async () => {
    const f = seed();
    await setOpeningBalance(
      db(f),
      { account: "bank", effectiveOn: "2026-06-01", amountBhd: -12.5 },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "record_opening_balance");
    expect(call, "it must go through the atomic function").toBeTruthy();
    expect(call!.args.p_amount_fils).toBe(-12500);
    expect(call!.args.p_account).toBe("bank");
    expect(call!.args.p_effective_on).toBe("2026-06-01");
  });

  it("records a zero rather than treating it as nothing to say", async () => {
    // Zero is an answer: the owner checked and the account started empty. It
    // is not the same as never having set one, and conflating them is the same
    // mistake B2-6 avoids for a zero cash count.
    const f = seed();
    await setOpeningBalance(
      db(f),
      {
        account: "register",
        effectiveOn: "2026-06-01",
        amountBhd: 0,
        note: "checked — started empty",
      },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "record_opening_balance")!;
    expect(call.args.p_amount_fils).toBe(0);
    expect(call.args.p_note).toBe("checked — started empty");
  });

  it("sends no note as null, not as an empty string", async () => {
    const f = seed();
    await setOpeningBalance(
      db(f),
      { account: "register", effectiveOn: "2026-06-01", amountBhd: 50 },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "record_opening_balance")!;
    expect(call.args.p_note).toBeNull();
  });
});

describe("removeOpeningBalance", () => {
  it("goes through the function that also reverses the movement", async () => {
    const f = seed();
    await removeOpeningBalance(db(f), "o-1");
    const call = f.rpcCalls.find((c) => c.fn === "delete_opening_balance");
    expect(call).toBeTruthy();
    expect(call!.args.p_id).toBe("o-1");
  });
});
