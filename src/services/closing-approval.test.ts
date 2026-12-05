import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { reviewClosing, updateClosing } from "./daily-closing";

const OWNER = "owner-1";
const WORKER = "worker-1";
const CLOSING = "c1111111-1111-1111-1111-111111111111";
const TALABAT = "p1111111-1111-1111-1111-111111111111";
const DATE = "2026-10-01";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * What the DATABASE does with an approval — all of it or none of it, under the
 * row lock, with RLS still applying — is proved against a real Postgres in
 * `supabase/tests/closing_approval.sql`. These assert what the SERVICE decided:
 * which settlements, what commission, how much cash, and that it asks for the
 * whole thing in one call.
 */
function seed(over: Record<string, unknown> = {}) {
  return makeFakeDb({
    daily_closings: [
      {
        id: CLOSING,
        report_date: DATE,
        status: "needs_review",
        total_orders: 10,
        discount_fils: 0,
        cash_sales_fils: 20000,
        cash_orders: 5,
        card_sales_fils: 30000,
        card_orders: 3,
        benefitpay_sales_fils: 10000,
        benefitpay_orders: 1,
        delivery_sales_fils: 10000,
        gross_sales_fils: 70000,
        cash_counted_fils: 20000,
        cash_expected_fils: 20000,
        cash_variance_fils: 0,
        notes: null,
        created_by: WORKER,
        ...over,
      },
    ],
    daily_closing_delivery_lines: [
      {
        id: "l-1",
        closing_id: CLOSING,
        platform_id: TALABAT,
        sales_fils: 10000,
        orders: 4,
      },
    ],
    delivery_platforms: [
      {
        id: TALABAT,
        name: "Talabat",
        // 25% plus 100 fils an order: 2500 + 400 = 2900.
        commission_bps: 2500,
        fixed_fee_fils: 100,
        active: true,
        sort_order: 1,
      },
    ],
    cash_movements: [],
    purchases: [],
    register_cash_outs: [],
    settlements: [],
  });
}

const approveArgs = (f: FakeDb) => {
  const call = f.rpcCalls.find((c) => c.fn === "approve_daily_closing");
  expect(call, "approval must go through the atomic function").toBeTruthy();
  return call!.args;
};

describe("reviewClosing — approve", () => {
  it("asks for the whole approval in one call", async () => {
    const f = seed();

    await reviewClosing(db(f), CLOSING, "approve", OWNER);

    // One write. The old path made up to eight, and a failure between them left
    // a day approved owing less than it does.
    expect(f.rpcCalls).toHaveLength(1);
    expect(f.rpcCalls[0].fn).toBe("approve_daily_closing");
  });

  it("sends the day's cash sales as the register cash-in", async () => {
    const f = seed();

    await reviewClosing(db(f), CLOSING, "approve", OWNER);

    expect(approveArgs(f).p_cash_in_fils).toBe(20000);
    expect(approveArgs(f).p_reviewer).toBe(OWNER);
  });

  it("builds one settlement per channel that took money", async () => {
    const f = seed();

    await reviewClosing(db(f), CLOSING, "approve", OWNER);

    expect(approveArgs(f).p_settlements).toEqual([
      {
        channel: "card",
        platform: null,
        platform_id: null,
        expected_fils: 30000,
        accrued_fee_fils: null,
        gross_fils: 30000,
        commission_bps: null,
        fixed_fee_fils: null,
      },
      {
        channel: "benefitpay",
        platform: null,
        platform_id: null,
        expected_fils: 10000,
        accrued_fee_fils: null,
        gross_fils: 10000,
        commission_bps: null,
        fixed_fee_fils: null,
      },
      {
        channel: "delivery",
        platform: "Talabat",
        platform_id: TALABAT,
        // 10000 gross − (25% + 4 × 100) = 7100 expected.
        expected_fils: 7100,
        accrued_fee_fils: 2900,
        gross_fils: 10000,
        // No dated rate in the fixture, so the platform's configured rate is
        // used and the snapshot stays null: the row says plainly that the rate
        // behind the figure is not on record, rather than naming one it cannot
        // stand behind.
        commission_bps: null,
        fixed_fee_fils: null,
      },
    ]);
  });

  it("creates nothing for a channel that took nothing", async () => {
    const f = seed({
      card_sales_fils: 0,
      benefitpay_sales_fils: 0,
      delivery_sales_fils: 0,
    });
    f.tables.daily_closing_delivery_lines = [];

    await reviewClosing(db(f), CLOSING, "approve", OWNER);

    expect(approveArgs(f).p_settlements).toEqual([]);
  });

  it("keeps a null variance null through approval", async () => {
    // An uncounted drawer must not acquire a variance just because the owner
    // approved the day.
    const f = seed({ cash_counted_fils: null, cash_variance_fils: null });

    await reviewClosing(db(f), CLOSING, "approve", OWNER);

    expect(approveArgs(f).p_variance_fils).toBeNull();
  });

  it("recomputes the expected drawer against the cash log, not the stored figure", async () => {
    // A cash expense was approved after the worker submitted. The expected
    // figure must move; the stored 20000 is stale.
    const f = seed();
    f.tables.cash_movements.push({
      id: "m-1",
      direction: "out",
      reason: "Expense — Cash",
      amount_fils: 5000,
      method: "Cash",
      occurred_on: DATE,
      affects_pl: true,
      account: "register",
      source_type: "expense",
      source_id: "e-1",
      created_by: OWNER,
    });

    await reviewClosing(db(f), CLOSING, "approve", OWNER);

    // 0 opening + 20000 sales − 5000 = 15000, so a 20000 count is 5000 over.
    expect(approveArgs(f).p_expected_fils).toBe(15000);
    expect(approveArgs(f).p_variance_fils).toBe(5000);
  });

  it("refuses a day that is not pending", async () => {
    const f = seed({ status: "approved" });

    await expect(
      reviewClosing(db(f), CLOSING, "approve", OWNER),
    ).rejects.toThrow(/not pending review/i);
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("rejecting voids the day and moves no money", async () => {
    const f = seed();

    await reviewClosing(db(f), CLOSING, "reject", OWNER);

    expect(f.tables.daily_closings[0].status).toBe("voided");
    expect(f.rpcCalls).toHaveLength(0);
    expect(f.tables.cash_movements).toHaveLength(0);
  });
});

describe("updateClosing — editing an approved day", () => {
  const edit = {
    discountBhd: 0,
    cashSalesBhd: 25,
    cashOrders: 5,
    cardSalesBhd: 20,
    cardOrders: 4,
    benefitpaySalesBhd: 0,
    benefitpayOrders: 0,
    deliveryLines: [],
    cashCountedBhd: 25,
  };

  it("rebuilds the figures, the lines and the money in one call", async () => {
    const f = seed({ status: "approved" });

    await updateClosing(db(f), CLOSING, edit, OWNER);

    expect(f.rpcCalls).toHaveLength(1);
    const args = f.rpcCalls[0].args;
    expect(f.rpcCalls[0].fn).toBe("update_daily_closing_with_effects");
    expect(args.p_repost).toBe(true);
    expect(args.p_cash_in_fils).toBe(25000);
    expect(args.p_figures).toMatchObject({
      card_sales_fils: 20000,
      cash_sales_fils: 25000,
      gross_sales_fils: 45000,
    });
    // The settlements follow the EDITED figures, not the stored ones.
    expect(args.p_settlements).toEqual([
      {
        channel: "card",
        platform: null,
        platform_id: null,
        expected_fils: 20000,
        accrued_fee_fils: null,
        gross_fils: 20000,
        commission_bps: null,
        fixed_fee_fils: null,
      },
    ]);
  });

  it("does not re-post money for a day that was never approved", async () => {
    const f = seed({ status: "needs_review" });

    await updateClosing(db(f), CLOSING, edit, OWNER);

    const args = f.rpcCalls[0].args;
    expect(args.p_repost).toBe(false);
    expect(args.p_settlements).toEqual([]);
  });

  it("refuses a day whose money has already been reconciled", async () => {
    const f = seed({ status: "approved" });
    f.tables.settlements.push({
      id: "s-1",
      channel: "card",
      status: "received",
      expected_fils: 30000,
      actual_fils: 30000,
      period_label: DATE,
      source_closing_id: CLOSING,
      auto_created: true,
    });

    await expect(updateClosing(db(f), CLOSING, edit, OWNER)).rejects.toThrow(
      /already been reconciled/i,
    );
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("refuses a rejected day", async () => {
    const f = seed({ status: "voided" });

    await expect(updateClosing(db(f), CLOSING, edit, OWNER)).rejects.toThrow(
      /rejected/i,
    );
    expect(f.rpcCalls).toHaveLength(0);
  });
});
