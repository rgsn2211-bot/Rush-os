import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { recordPayout, recordExpense } from "./money";
import { logCashOut } from "./register-cash-out";
import { isUniqueViolation } from "@/repositories/idempotent";
import { newIdempotencyKey } from "@/lib/idempotency";
import {
  getBankBalance,
  getRegisterBalance,
  listCashMovements,
} from "@/repositories/cash-movements";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

const KEY_A = "11111111-1111-4111-8111-111111111111";
const KEY_B = "22222222-2222-4222-8222-222222222222";

/**
 * The rule these exist to protect, in the owner's own words: *two card payouts
 * of 24.565 BHD on 2026-11-24 were both genuinely received; they are not
 * duplicates*. So a repeated SUBMISSION must be caught, and two distinct
 * payments that merely look alike must both go through. Those are different
 * questions, and only the key answers the first one.
 */
describe("two payments that look identical both record", () => {
  it("records both 24.565 BHD card payouts of the same day", async () => {
    const f = makeFakeDb({ settlement_payments: [], cash_movements: [] });

    const { payment: first } = await recordPayout(
      db(f),
      {
        channel: "card",
        amountBhd: 24.565,
        receivedOn: "2026-11-24",
        idempotencyKey: KEY_A,
      },
      OWNER,
    );
    const { payment: second } = await recordPayout(
      db(f),
      {
        channel: "card",
        amountBhd: 24.565,
        receivedOn: "2026-11-24",
        idempotencyKey: KEY_B,
      },
      OWNER,
    );

    expect(first.id).not.toBe(second.id);
    expect(f.tables.settlement_payments).toHaveLength(2);
    // Both arrived, so both are in the bank: 49.130 BHD, not 24.565.
    expect(await getBankBalance(db(f))).toBe(49130);
  });

  it("records them even with no key at all", async () => {
    // The key is optional. Without one, nothing may be deduplicated: there is
    // no evidence the two submissions are the same action.
    const f = makeFakeDb({ settlement_payments: [], cash_movements: [] });

    for (let i = 0; i < 2; i++) {
      await recordPayout(
        db(f),
        { channel: "card", amountBhd: 24.565, receivedOn: "2026-11-24" },
        OWNER,
      );
    }

    expect(f.tables.settlement_payments).toHaveLength(2);
    expect(await getBankBalance(db(f))).toBe(49130);
  });

  it("records two expenses of the same amount, date and category", async () => {
    const f = makeFakeDb({ expenses: [], expense_lines: [], cash_movements: [] });

    for (const key of [KEY_A, KEY_B]) {
      await recordExpense(
        db(f),
        {
          recognisedOn: "2026-11-24",
          paidOn: "2026-11-24",
          method: "Cash",
          lines: [{ category: "Other", amountBhd: 5 }],
          idempotencyKey: key,
        },
        OWNER,
      );
    }

    expect(f.tables.expenses).toHaveLength(2);
    expect(await getRegisterBalance(db(f))).toBe(-10000);
  });
});

describe("a repeated submission records once", () => {
  it("returns the first payout and posts no second bank credit", async () => {
    // A double-click, or a retry after a timeout: the same key, twice.
    const f = makeFakeDb({ settlement_payments: [], cash_movements: [] });

    const { payment: first } = await recordPayout(
      db(f),
      {
        channel: "card",
        amountBhd: 24.565,
        receivedOn: "2026-11-24",
        idempotencyKey: KEY_A,
      },
      OWNER,
    );
    const { payment: replay } = await recordPayout(
      db(f),
      {
        channel: "card",
        amountBhd: 24.565,
        receivedOn: "2026-11-24",
        idempotencyKey: KEY_A,
      },
      OWNER,
    );

    // Same record returned, not an error: the action did go through, and
    // reporting a failure would have the owner enter it again.
    expect(replay.id).toBe(first.id);
    expect(f.tables.settlement_payments).toHaveLength(1);
    expect(await getBankBalance(db(f))).toBe(24565);
    expect(await listCashMovements(db(f))).toHaveLength(1);
  });

  it("returns the first expense and debits the account once", async () => {
    const f = makeFakeDb({ expenses: [], expense_lines: [], cash_movements: [] });

    const first = await recordExpense(
      db(f),
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Cash",
        lines: [
          { category: "Utilities", amountBhd: 60 },
          { category: "Other", amountBhd: 39.5 },
        ],
        idempotencyKey: KEY_A,
      },
      OWNER,
    );
    const replay = await recordExpense(
      db(f),
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Cash",
        lines: [
          { category: "Utilities", amountBhd: 60 },
          { category: "Other", amountBhd: 39.5 },
        ],
        idempotencyKey: KEY_A,
      },
      OWNER,
    );

    expect(replay.id).toBe(first.id);
    expect(f.tables.expenses).toHaveLength(1);
    expect(await getRegisterBalance(db(f))).toBe(-99500);
    // The lines are not duplicated under the surviving expense either.
    expect(f.tables.expense_lines).toHaveLength(2);
    expect(replay.lines).toHaveLength(2);
  });

  it("returns the first cash-out and drops the till once", async () => {
    // The tablet case: a worker taps Submit twice. The register used to fall
    // twice for one withdrawal.
    const f = makeFakeDb({ register_cash_outs: [], cash_movements: [] });

    const first = await logCashOut(
      db(f),
      {
        kind: "withdrawal",
        amountBhd: 20,
        reason: "sent boss benefit",
        idempotencyKey: KEY_A,
      },
      OWNER,
    );
    const replay = await logCashOut(
      db(f),
      {
        kind: "withdrawal",
        amountBhd: 20,
        reason: "sent boss benefit",
        idempotencyKey: KEY_A,
      },
      OWNER,
    );

    expect(replay.id).toBe(first.id);
    expect(f.tables.register_cash_outs).toHaveLength(1);
    expect(await getRegisterBalance(db(f))).toBe(-20000);
  });
});

describe("newIdempotencyKey", () => {
  it("gives a distinct key each time, long enough for the schema to accept", async () => {
    const keys = new Set(Array.from({ length: 200 }, newIdempotencyKey));
    expect(keys.size).toBe(200);
    for (const k of keys) {
      expect(k.length).toBeGreaterThanOrEqual(16);
      expect(k.length).toBeLessThanOrEqual(64);
    }
  });
});

describe("isUniqueViolation", () => {
  it("recognises the SQLSTATE and the message, and nothing else", async () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(
      isUniqueViolation({
        message: 'duplicate key value violates unique constraint "x_uidx"',
      }),
    ).toBe(true);
    expect(isUniqueViolation({ code: "23503" })).toBe(false); // foreign key
    expect(isUniqueViolation({ code: "23502" })).toBe(false); // not null
    expect(isUniqueViolation({ message: "network error" })).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
  });
});
