import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { getPayables, payExpense } from "./money";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

function expenseRow(over: Record<string, unknown> = {}) {
  return {
    id: "e-1",
    recognised_on: "2026-11-01",
    due_on: "2026-12-10",
    paid_on: null,
    method: "Bank transfer",
    account: "bank",
    note: "Electricity",
    reference: null,
    idempotency_key: null,
    total_fils: 99500,
    created_by: OWNER,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    ...over,
  };
}

function purchaseRow(over: Record<string, unknown> = {}) {
  return {
    id: "pu-1",
    supplier_id: "sup-1",
    purchased_on: "2026-11-20",
    is_paid: false,
    paid_method: null,
    paid_on: null,
    due_date: "2026-12-01",
    total_fils: 41500,
    image_path: null,
    status: "approved",
    received_on: "2026-11-21",
    created_by: OWNER,
    created_at: "2026-11-20T00:00:00Z",
    updated_at: "2026-11-20T00:00:00Z",
    ...over,
  };
}

const seed = (over: Record<string, unknown[]> = {}) =>
  makeFakeDb({
    expenses: [],
    expense_lines: [],
    purchases: [],
    suppliers: [{ id: "sup-1", name: "Bahrain Coffee Co", active: true }],
    cash_movements: [],
    ...over,
  });

describe("getPayables", () => {
  it("includes an unpaid expense, which it never used to", async () => {
    // It returned unpaid purchases only, so a bill recognised but not settled
    // appeared in no total on any screen — not Money Out, not the cash-flow
    // projection, not the overview tile.
    const rows = await getPayables(db(seed({ expenses: [expenseRow()] })));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "expense",
      id: "e-1",
      label: "Electricity",
      totalFils: 99500,
      recognisedOn: "2026-11-01",
      dueOn: "2026-12-10",
    });
  });

  it("leaves out an expense that has been paid", async () => {
    const rows = await getPayables(
      db(seed({ expenses: [expenseRow({ paid_on: "2026-11-09" })] })),
    );
    expect(rows).toEqual([]);
  });

  it("names the supplier behind an unpaid purchase", async () => {
    // Resolved in the service so that "what do I owe" is one complete answer,
    // rather than a list the page has to finish assembling.
    const rows = await getPayables(db(seed({ purchases: [purchaseRow()] })));
    expect(rows[0]).toMatchObject({
      kind: "purchase",
      label: "Bahrain Coffee Co",
      dueOn: "2026-12-01",
      recognisedOn: "2026-11-21",
    });
  });

  it("recognises a purchase on its order date until the goods land", async () => {
    const rows = await getPayables(
      db(seed({ purchases: [purchaseRow({ received_on: null, status: "ordered" })] })),
    );
    // Never created_at: on a backdated entry that is the day it was typed,
    // which is the wrong period.
    expect(rows[0].recognisedOn).toBe("2026-11-20");
  });

  it("keeps a purchase with no supplier and no due date", async () => {
    // Most purchases in the live data have no supplier recorded. Dropping them
    // would hide real liabilities.
    const rows = await getPayables(
      db(
        seed({
          purchases: [purchaseRow({ supplier_id: null, due_date: null })],
        }),
      ),
    );
    expect(rows[0]).toMatchObject({ label: "Cash purchase", dueOn: null });
  });

  it("leaves out a voided purchase", async () => {
    const rows = await getPayables(
      db(seed({ purchases: [purchaseRow({ status: "voided" })] })),
    );
    expect(rows).toEqual([]);
  });

  it("answers for both kinds at once", async () => {
    const rows = await getPayables(
      db(seed({ expenses: [expenseRow()], purchases: [purchaseRow()] })),
    );
    expect(rows.map((r) => r.kind).sort()).toEqual(["expense", "purchase"]);
    expect(rows.reduce((s, r) => s + r.totalFils, 0)).toBe(141000);
  });
});

describe("payExpense", () => {
  it("goes through the same atomic update an edit uses", async () => {
    const f = seed({
      expenses: [expenseRow()],
      expense_lines: [
        {
          id: "l-1",
          expense_id: "e-1",
          category: "Utilities",
          amount_fils: 99500,
          description: null,
        },
      ],
    });

    await payExpense(db(f), "e-1", { paidOn: "2026-12-05", method: "Cash" }, OWNER);

    const call = f.rpcCalls.find((c) => c.fn === "update_expense_with_movement");
    expect(call, "paying must use the atomic function").toBeTruthy();
    expect(call!.args.p_paid_on).toBe("2026-12-05");
    // The method moves the money to a different account — the September fault.
    expect(call!.args.p_method).toBe("Cash");
    expect(call!.args.p_account).toBe("register");
    // And the cost stays in its own period: paying does not move it.
    expect(call!.args.p_recognised_on).toBe("2026-11-01");
  });

  it("keeps the recorded method when none is given", async () => {
    const f = seed({ expenses: [expenseRow()], expense_lines: [] });
    await payExpense(db(f), "e-1", { paidOn: "2026-12-05" }, OWNER);
    const call = f.rpcCalls.find((c) => c.fn === "update_expense_with_movement")!;
    expect(call.args.p_method).toBe("Bank transfer");
    expect(call.args.p_account).toBe("bank");
  });

  it("refuses to pay one that is already paid", async () => {
    const f = seed({ expenses: [expenseRow({ paid_on: "2026-11-09" })] });
    await expect(
      payExpense(db(f), "e-1", { paidOn: "2026-12-05" }, OWNER),
    ).rejects.toThrow(/already paid/i);
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("refuses an expense that does not exist", async () => {
    const f = seed();
    await expect(
      payExpense(db(f), "nope", { paidOn: "2026-12-05" }, OWNER),
    ).rejects.toThrow(/not found/i);
  });
});
