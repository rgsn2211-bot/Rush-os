import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb } from "@/test-stubs/fake-supabase";
import { getProfitReport } from "@/services/profit";
import { getInventoryInsights } from "@/services/inventory-insights";
import { resolvePeriod } from "@/lib/dates";

const PERIOD = resolvePeriod("2026-12-01", "2026-12-31");

const closing = (date: string, netSalesFils: number, orders: number) => ({
  id: `c-${date}`,
  report_date: date,
  status: "approved",
  total_orders: orders,
  discount_fils: 0,
  cash_sales_fils: netSalesFils,
  cash_orders: orders,
  card_sales_fils: 0,
  card_orders: 0,
  benefitpay_sales_fils: 0,
  benefitpay_orders: 0,
  delivery_sales_fils: 0,
  net_sales_fils: netSalesFils,
  cash_counted_fils: netSalesFils,
  cash_expected_fils: netSalesFils,
  cash_variance_fils: 0,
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
  cash_movements: [],
  cost_restatements: [],
  pos_sales_rows: [],
};

/**
 * The Profit report's own figures cannot tell the owner that a day's cost of
 * sales never landed: revenue goes in, no COGS goes in, and the arithmetic is
 * as consistent as ever. These tests assert the report says so itself.
 */
describe("the Profit report reports its own COGS coverage", () => {
  it("reproduces the live 2026-12-04 gap end to end", async () => {
    // Two trading days. The 3rd is complete. The 4th has an approved closing of
    // 42,930 fils over 17 orders and an import at status 'processed' whose
    // inventory_deducted is false, so nothing was ever taken out of stock.
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        closing("2026-12-03", 51000, 20),
        closing("2026-12-04", 42930, 17),
      ],
      pos_imports: [
        {
          id: "imp3",
          report_date: "2026-12-03",
          status: "processed",
          inventory_deducted: true,
          report_type: "sales_by_item",
          branch: "main",
          file_name: "3.xlsx",
          file_hash: "h3",
        },
        {
          id: "imp4",
          report_date: "2026-12-04",
          status: "processed",
          inventory_deducted: false,
          report_type: "sales_by_item",
          branch: "main",
          file_name: "4.xlsx",
          file_hash: "h4",
        },
      ],
      inventory_usage: [
        {
          id: "u1",
          occurred_on: "2026-12-03",
          source_type: "pos_import",
          source_id: "imp3",
          inventory_item_id: "item1",
          qty_base: 100,
          cogs_fils: 17000,
        },
      ],
    });

    const report = await getProfitReport(db as unknown as SupabaseClient, PERIOD);

    expect(report.coverage.approvedDays).toBe(2);
    expect(report.coverage.daysWithCogs).toBe(1);
    expect(report.coverage.days).toEqual([
      {
        date: "2026-12-04",
        netSalesFils: 42930,
        orders: 17,
        problem: "import_not_deducted",
      },
    ]);
    expect(report.coverage.revenueAtRiskFils).toBe(42930);

    // And the thing the warning is about: that revenue IS in the rollup while
    // its cost is not, so profit is overstated by the whole day's cost.
    expect(report.revenue.netSalesFils).toBe(93930);
    expect(report.cogs.totalFils).toBe(17000);
  });

  it("says nothing when every day's cost landed", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [closing("2026-12-03", 51000, 20)],
      pos_imports: [
        {
          id: "imp3",
          report_date: "2026-12-03",
          status: "processed",
          inventory_deducted: true,
          report_type: "sales_by_item",
          branch: "main",
          file_name: "3.xlsx",
          file_hash: "h3",
        },
      ],
      inventory_usage: [
        {
          id: "u1",
          occurred_on: "2026-12-03",
          source_type: "pos_import",
          source_id: "imp3",
          inventory_item_id: "item1",
          qty_base: 100,
          cogs_fils: 17000,
        },
      ],
    });

    const report = await getProfitReport(db as unknown as SupabaseClient, PERIOD);
    expect(report.coverage.days).toEqual([]);
    expect(report.coverage.revenueAtRiskFils).toBe(0);
  });

  it("ignores a day whose closing is still in review", async () => {
    // 2026-12-05 in the live data: import pending, closing needs_review. Work
    // in flight, not a fault — warning here would cry wolf every evening.
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        { ...closing("2026-12-05", 40000, 15), status: "needs_review" },
      ],
      pos_imports: [
        {
          id: "imp5",
          report_date: "2026-12-05",
          status: "pending",
          inventory_deducted: false,
          report_type: "sales_by_item",
          branch: "main",
          file_name: "5.xlsx",
          file_hash: "h5",
        },
      ],
      inventory_usage: [],
    });

    const report = await getProfitReport(db as unknown as SupabaseClient, PERIOD);
    expect(report.coverage.days).toEqual([]);
    expect(report.coverage.approvedDays).toBe(0);
  });

  it("does not count a voided import as cover for the day", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [closing("2026-12-03", 51000, 20)],
      pos_imports: [
        {
          id: "impv",
          report_date: "2026-12-03",
          status: "voided",
          inventory_deducted: true,
          report_type: "sales_by_item",
          branch: "main",
          file_name: "v.xlsx",
          file_hash: "hv",
        },
      ],
      inventory_usage: [],
    });

    const report = await getProfitReport(db as unknown as SupabaseClient, PERIOD);
    expect(report.coverage.days[0].problem).toBe("no_import");
  });
});

describe("Inventory Insights reports faults in the item records", () => {
  const item = (
    id: string,
    name: string,
    category: string | null,
    cost = 1000,
  ) => ({
    id,
    name,
    category,
    base_unit: "pc",
    purchase_unit: "pc",
    units_per_purchase: 1,
    stock_base_qty: 10,
    stock_value_fils: cost * 10,
    status: "approved",
    default_cost_fils: cost,
    last_unit_cost_fils: cost,
    costing_method: "weighted_average",
    base_per_stock: 1,
    stock_unit: "pc",
  });

  it("finds the split spelling and the free ingredient", async () => {
    const db = makeFakeDb({
      inventory_usage: [],
      suppliers: [],
      inventory_items: [
        item("i1", "8oz cup", "Packaging"),
        item("i2", "12oz Lids", "Packiging", 0),
        item("i3", "Fresh Milk", "Dairy"),
      ],
      products: [{ id: "p1", name: "Latte", status: "approved" }],
      recipe_ingredients: [
        { id: "r1", product_id: "p1", inventory_item_id: "i2", qty_base: 1 },
        { id: "r2", product_id: "p1", inventory_item_id: "i3", qty_base: 200 },
      ],
    });

    const insights = await getInventoryInsights(db as unknown as SupabaseClient);
    const q = insights.dataQuality;

    expect(q.clean).toBe(false);
    expect(q.categoryClashes).toHaveLength(1);
    expect(
      q.categoryClashes[0].variants.map((v) => v.category).sort(),
    ).toEqual(["Packaging", "Packiging"]);
    expect(q.zeroCostInRecipes).toEqual([
      { id: "i2", name: "12oz Lids", category: "Packiging", recipeCount: 1 },
    ]);
  });

  it("does not count a voided product's recipe", async () => {
    const db = makeFakeDb({
      inventory_usage: [],
      suppliers: [],
      inventory_items: [item("i2", "12oz Lids", "Packiging", 0)],
      products: [{ id: "p1", name: "Retired", status: "voided" }],
      recipe_ingredients: [
        { id: "r1", product_id: "p1", inventory_item_id: "i2", qty_base: 1 },
      ],
    });

    const insights = await getInventoryInsights(db as unknown as SupabaseClient);
    // Zero cost, but no live recipe depends on it, so nothing is mis-costed.
    expect(insights.dataQuality.zeroCostInRecipes).toEqual([]);
  });

  it("is clean when the records are tidy", async () => {
    const db = makeFakeDb({
      inventory_usage: [],
      suppliers: [],
      inventory_items: [
        item("i1", "8oz cup", "Packaging"),
        item("i3", "Fresh Milk", "Dairy"),
      ],
      products: [{ id: "p1", name: "Latte", status: "approved" }],
      recipe_ingredients: [
        { id: "r2", product_id: "p1", inventory_item_id: "i3", qty_base: 200 },
      ],
    });

    const insights = await getInventoryInsights(db as unknown as SupabaseClient);
    expect(insights.dataQuality.clean).toBe(true);
  });
});
