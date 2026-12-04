import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { markRecurringPaid } from "./money";
import { todayInBahrain } from "@/lib/dates";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;
// The shop's date, not the server's. This used to read
// `new Date().toISOString()`, which asserted the very bug it was meant to
// guard: from 21:00 UTC onwards Bahrain is already on the next day, so a
// payment recorded in the evening was dated yesterday.
const today = todayInBahrain;

function rent(over: Record<string, unknown> = {}) {
  return {
    id: "rc-1",
    name: "Rent",
    cost_type: "Rent",
    amount_fils: 100000,
    frequency: "Monthly",
    next_due_date: "2026-07-01",
    default_method: "Bank transfer",
    active: true,
    created_by: OWNER,
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
    ...over,
  };
}

describe("markRecurringPaid — advance N periods", () => {
  it("books one expense per period at its due date, one cash-out today per period", async () => {
    const f = makeFakeDb({ recurring_costs: [rent()] });

    await markRecurringPaid(db(f), "rc-1", 3, OWNER);

    const expenses = f.tables.expenses;
    expect(expenses).toHaveLength(3);

    // Each period is RECOGNISED in its own month — that is what keeps a
    // quarter's rent out of one month's P&L.
    expect(expenses.map((e) => e.recognised_on).sort()).toEqual([
      "2026-07-01",
      "2026-08-01",
      "2026-09-01",
    ]);
    // ...and each is due on its own date, for ageing.
    expect(expenses.map((e) => e.due_on).sort()).toEqual([
      "2026-07-01",
      "2026-08-01",
      "2026-09-01",
    ]);
    // ...but every one of them was PAID today, because that is when the money
    // left. These three facts used to be collapsed into a single `spent_on`,
    // so the P&L read the period while the cash log read "today" and the two
    // disagreed by construction.
    expect(expenses.every((e) => e.paid_on === today())).toBe(true);

    const mv = f.tables.cash_movements;
    expect(mv).toHaveLength(3);
    // The movement follows paid_on, never the recognition period: paying
    // arrears today means the cash left today.
    expect(mv.every((m) => m.occurred_on === today())).toBe(true);
    expect(mv.every((m) => m.amount_fils === 100000)).toBe(true);
    expect(mv.every((m) => m.account === "bank")).toBe(true);

    // next due advances by the 3 covered periods
    expect(f.tables.recurring_costs[0].next_due_date).toBe("2026-10-01");
  });

  it("defaults to a single period", async () => {
    const f = makeFakeDb({ recurring_costs: [rent()] });
    await markRecurringPaid(db(f), "rc-1", 1, OWNER);
    expect(f.tables.expenses).toHaveLength(1);
    expect(f.tables.recurring_costs[0].next_due_date).toBe("2026-08-01");
  });

  it("forces a single payment for One-time and deactivates it", async () => {
    const f = makeFakeDb({
      recurring_costs: [rent({ frequency: "One-time" })],
    });
    await markRecurringPaid(db(f), "rc-1", 5, OWNER);
    expect(f.tables.expenses).toHaveLength(1);
    expect(f.tables.recurring_costs[0].active).toBe(false);
  });
});
