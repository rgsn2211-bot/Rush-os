import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb } from "@/test-stubs/fake-supabase";
import { getCashBridge } from "@/services/cash-bridge";
import { resolvePeriod } from "@/lib/dates";

const PERIOD = resolvePeriod("2026-11-01", "2026-11-30");

const closing = (date: string, cash: number, card: number) => ({
  id: `c-${date}`,
  report_date: date,
  status: "approved",
  total_orders: 10,
  discount_fils: 0,
  cash_sales_fils: cash,
  cash_orders: 5,
  card_sales_fils: card,
  card_orders: 5,
  benefitpay_sales_fils: 0,
  benefitpay_orders: 0,
  delivery_sales_fils: 0,
  net_sales_fils: cash + card,
  cash_counted_fils: cash,
  cash_expected_fils: cash,
  cash_variance_fils: 0,
});

const movement = (
  id: string,
  occurredOn: string,
  account: "register" | "bank",
  direction: "in" | "out",
  amountFils: number,
  sourceType: string | null,
) => ({
  id,
  occurred_on: occurredOn,
  account,
  direction,
  amount_fils: amountFils,
  source_type: sourceType,
  source_id: sourceType ? `${id}-src` : null,
  reason: "test",
  affects_pl: false,
});

const empty = {
  daily_closing_delivery_lines: [],
  delivery_platforms: [],
  products: [],
  inventory_items: [],
  expenses: [],
  expense_lines: [],
  complimentary_logs: [],
  settlements: [],
  settlement_payments: [],
  cost_restatements: [],
  pos_sales_rows: [],
  pos_imports: [],
  inventory_usage: [],
};

describe("getCashBridge", () => {
  it("explains a month that made a profit and still lost cash", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        // 300.000 of sales, only 50.000 of it cash in the till.
        closing("2026-11-10", 50000, 250000),
      ],
      cash_movements: [
        movement("m1", "2026-11-10", "register", "in", 50000, "daily_closing"),
        // Last month's bills, paid this month.
        movement("m2", "2026-11-09", "bank", "out", 400000, "expense"),
        // Opening balance before the period.
        movement("m0", "2026-10-01", "bank", "in", 600000, null),
      ],
    });

    const bridge = await getCashBridge(db as unknown as SupabaseClient, PERIOD);

    // No COGS, no expenses recognised in the period: profit is the sales.
    expect(bridge.netProfitFils).toBe(300000);
    // Cash: +50,000 in, −400,000 out.
    expect(bridge.actualChangeFils).toBe(-350000);
    expect(bridge.residualFils).toBe(0);

    const byKey = new Map(bridge.lines.map((l) => [l.key, l.fils]));
    expect(byKey.get("sales")).toBe(-250000); // the card money has not arrived
    expect(byKey.get("expenses")).toBe(-400000); // paid, never charged here
  });

  it("takes opening cash from before the period, not from its own movements", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [],
      cash_movements: [
        movement("m0", "2026-09-15", "register", "in", 558200, null),
        movement("m1", "2026-11-05", "bank", "in", 10000, "settlement_payout"),
      ],
    });

    const bridge = await getCashBridge(db as unknown as SupabaseClient, PERIOD);
    expect(bridge.openingCashFils).toBe(558200);
    expect(bridge.closingCashFils).toBe(568200);
    expect(bridge.actualChangeFils).toBe(10000);
    expect(bridge.residualFils).toBe(0);
  });

  it("excludes a movement dated after the period from the change", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [],
      cash_movements: [
        movement("m1", "2026-11-15", "bank", "in", 10000, "settlement_payout"),
        movement("m2", "2026-12-15", "bank", "in", 99000, "settlement_payout"),
      ],
    });

    const bridge = await getCashBridge(db as unknown as SupabaseClient, PERIOD);
    expect(bridge.actualChangeFils).toBe(10000);
    expect(bridge.closingCashFils).toBe(10000);
    expect(bridge.residualFils).toBe(0);
  });

  it("nets a register-to-bank deposit out of the statement", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [],
      cash_movements: [
        movement("t1", "2026-11-20", "register", "out", 491024, "cash_transfer"),
        movement("t2", "2026-11-20", "bank", "in", 491024, "cash_transfer"),
      ],
    });

    const bridge = await getCashBridge(db as unknown as SupabaseClient, PERIOD);
    expect(bridge.actualChangeFils).toBe(0);
    expect(bridge.lines.find((l) => l.key === "other")!.fils).toBe(0);
    expect(bridge.residualFils).toBe(0);
  });

  it("shows owner money as the reason a loss-making month kept its cash", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [],
      expenses: [
        {
          id: "e1",
          recognised_on: "2026-11-05",
          due_on: "2026-11-05",
          paid_on: "2026-11-05",
          total_fils: 100000,
          method: "Cash",
          account: "register",
          is_paid: true,
        },
      ],
      expense_lines: [
        {
          id: "el1",
          expense_id: "e1",
          category: "Rent",
          amount_fils: 100000,
          description: null,
        },
      ],
      cash_movements: [
        movement("m1", "2026-11-05", "register", "out", 100000, "expense"),
        movement("m2", "2026-11-06", "register", "in", 517060, "owner_capital"),
      ],
    });

    const bridge = await getCashBridge(db as unknown as SupabaseClient, PERIOD);
    expect(bridge.netProfitFils).toBe(-100000);
    expect(bridge.actualChangeFils).toBe(417060);
    expect(bridge.lines.find((l) => l.key === "capital")!.fils).toBe(517060);
    expect(bridge.residualFils).toBe(0);
  });

  it("closes on an empty period", async () => {
    const db = makeFakeDb({ ...empty, daily_closings: [], cash_movements: [] });
    const bridge = await getCashBridge(db as unknown as SupabaseClient, PERIOD);
    expect(bridge.residualFils).toBe(0);
    expect(bridge.actualChangeFils).toBe(0);
    expect(bridge.netProfitFils).toBe(0);
  });
});
