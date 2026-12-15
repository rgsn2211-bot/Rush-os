import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { markRecurringPaid, getPayables } from "./money";
import { todayInBahrain } from "@/lib/dates";

const OWNER = "owner-1";
const WORKER = "worker-1";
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

/**
 * A delivery can sit in the owed total before anyone has priced it.
 *
 * An order drafted with no expected price carries zero, and a worker's receipt
 * carries whatever was typed at the door — so the payables figure reads as
 * complete while being a floor. The remedy is to SAY so, not to change the
 * arithmetic: the audited totals must not move by a fil.
 */
describe("getPayables — which costs are settled", () => {
  function purchase(over: Record<string, unknown> = {}) {
    return {
      id: "pu-1",
      supplier_id: "sup-1",
      purchased_on: "2026-12-04",
      received_on: null,
      status: "needs_review",
      total_fils: 0,
      is_paid: false,
      paid_method: null,
      paid_on: null,
      due_date: "2026-12-20",
      mode: "supplier_delivery",
      created_by: WORKER,
      created_at: "2026-12-04T10:00:00Z",
      updated_at: "2026-12-04T10:00:00Z",
      ...over,
    };
  }

  function seed(purchases: Record<string, unknown>[]) {
    return makeFakeDb({
      purchases,
      purchase_items: [],
      expenses: [],
      suppliers: [{ id: "sup-1", name: "Dairy Co", active: true }],
    });
  }

  it("flags a delivery the owner has not priced yet", async () => {
    const f = seed([purchase()]);

    const payables = await getPayables(db(f));

    expect(payables).toHaveLength(1);
    expect(payables[0].costConfirmed).toBe(false);
    // The figure is untouched — a zero still adds zero. What changes is that
    // the screen can now say the total is a floor rather than a fact.
    expect(payables[0].totalFils).toBe(0);
  });

  it("treats an approved delivery as priced", async () => {
    const f = seed([
      purchase({ status: "approved", total_fils: 24_000, received_on: "2026-12-04" }),
    ]);

    const payables = await getPayables(db(f));

    expect(payables[0].costConfirmed).toBe(true);
    expect(payables[0].totalFils).toBe(24_000);
  });

  it("keeps exactly the same rows in the owed total as before", async () => {
    /*
     * The guard on the audited figures. `costConfirmed` is a label, and the
     * filter it sits beside — unpaid and not voided — is what decides the
     * total. A voided delivery stays out whatever its cost says, and a pending
     * one stays IN: it is owed, it is simply not yet priced.
     */
    const f = seed([
      purchase({ id: "pu-void", status: "voided", total_fils: 99_000 }),
      purchase({ id: "pu-paid", status: "approved", is_paid: true, total_fils: 50_000 }),
      purchase({ id: "pu-pending", status: "needs_review", total_fils: 0 }),
      purchase({ id: "pu-ordered", status: "ordered", total_fils: 7_000 }),
    ]);

    const payables = await getPayables(db(f));

    expect(payables.map((p) => p.id).sort()).toEqual(["pu-ordered", "pu-pending"]);
    expect(payables.reduce((sum, p) => sum + p.totalFils, 0)).toBe(7_000);
    expect(payables.every((p) => !p.costConfirmed)).toBe(true);
  });
});
