import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { getItemCostReport } from "@/services/item-cost-report";
import { getProfitReport } from "@/services/profit";
import { recordCogsAdjustment } from "@/services/cogs-adjustments";
import { resolvePeriod } from "@/lib/dates";

/**
 * Per-item cost for a chosen period. It reads the same ledger Profit and
 * Losses read, so the three can never disagree about the same days.
 */

const db = (f: FakeDb) => f as unknown as SupabaseClient;

const JULY = resolvePeriod("2026-07-01", "2026-07-31");
const AUGUST = resolvePeriod("2026-08-01", "2026-08-31");
const MILK = "item-milk";
const CUPS = "item-cups";

const item = (id: string, name: string) => ({
  id,
  name,
  base_unit: "pc",
  stock_unit: "pc",
  base_per_stock: 1,
  status: "approved",
  stock_base_qty: 0,
  stock_value_fils: 0,
});

const usage = (
  id: string,
  itemId: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  occurred_on: "2026-07-10",
  source_type: "pos_import",
  source_id: "imp1",
  inventory_item_id: itemId,
  product_id: "prod1",
  product_group_id: "g1",
  product_group_name: "Menu",
  qty_base: 100,
  cogs_fils: 1000,
  usage_class: "sold",
  reclassified_from_id: null,
  created_at: "2026-07-10T00:00:00Z",
  ...over,
});

function seed(usageRows: Record<string, unknown>[]): FakeDb {
  return makeFakeDb({
    inventory_usage: usageRows,
    inventory_items: [item(MILK, "Milk"), item(CUPS, "Cups")],
    cogs_adjustments: [],
    daily_closings: [],
    daily_closing_delivery_lines: [],
    delivery_platforms: [],
    products: [{ id: "prod1", name: "Latte", group_id: "g1", status: "approved" }],
    pos_imports: [],
    pos_sales_rows: [],
    complimentary_logs: [],
    expenses: [],
    expense_lines: [],
    settlements: [],
    settlement_payments: [],
    cash_movements: [],
  });
}

describe("per-item cost for a period", () => {
  it("agrees with the Profit report on POS cost for the same range", async () => {
    const f = seed([
      usage("u1", MILK),
      usage("u2", CUPS, { cogs_fils: 600, qty_base: 50 }),
    ]);

    const [costs, profit] = await Promise.all([
      getItemCostReport(db(f), JULY),
      getProfitReport(db(f), JULY),
    ]);

    const soldTotal = costs.lines.reduce((s, l) => s + l.soldFils, 0);
    expect(soldTotal).toBe(profit.cogs.ledgerFils);

    for (const line of profit.cogs.byItem) {
      const mine = costs.lines.find(
        (l) => l.inventoryItemId === line.inventoryItemId,
      )!;
      expect(mine.soldFils).toBe(line.cogsFils);
    }
  });

  it("ranks items by cost and reports each one's share", async () => {
    const f = seed([
      usage("u1", MILK, { cogs_fils: 3000 }),
      usage("u2", CUPS, { cogs_fils: 1000 }),
    ]);

    const report = await getItemCostReport(db(f), JULY);

    expect(report.lines.map((l) => l.name)).toEqual(["Milk", "Cups"]);
    expect(report.totalFils).toBe(4000);
    expect(report.lines[0].sharePct).toBeCloseTo(75, 5);
    expect(report.lines[1].sharePct).toBeCloseTo(25, 5);
  });

  it("splits cost by how the stock left, not by what recorded it", async () => {
    const f = seed([
      usage("u1", MILK, { cogs_fils: 800 }),
      // A waste entry the owner reclassified as ordinary internal use.
      usage("u2", MILK, {
        source_type: "waste",
        source_id: "w1",
        cogs_fils: 100,
        usage_class: "used",
        qty_base: 10,
      }),
      usage("u3", MILK, {
        source_type: "count",
        source_id: "c1",
        cogs_fils: 100,
        usage_class: "shrinkage",
        qty_base: 10,
      }),
    ]);

    const line = (await getItemCostReport(db(f), JULY)).lines[0];

    expect(line.mix.sold).toBe(800);
    expect(line.mix.used).toBe(100);
    expect(line.mix.shrinkage).toBe(100);
    expect(line.cogsFils).toBe(1000);
    // Only what was wasted or went missing counts against the waste rate.
    expect(line.mix.wasteRatePct).toBeCloseTo(10, 5);
  });

  it("computes an average unit cost over the period", async () => {
    const f = seed([usage("u1", MILK, { qty_base: 200, cogs_fils: 1000 })]);

    const line = (await getItemCostReport(db(f), JULY)).lines[0];

    expect(line.avgUnitCostFils).toBeCloseTo(5, 8);
  });

  it("counts only the selected period", async () => {
    const f = seed([
      usage("u1", MILK),
      usage("u2", MILK, { occurred_on: "2026-08-05", cogs_fils: 9999 }),
    ]);

    expect((await getItemCostReport(db(f), JULY)).totalFils).toBe(1000);
    expect((await getItemCostReport(db(f), AUGUST)).totalFils).toBe(9999);
  });

  it("folds an item-linked manual adjustment into that item's cost", async () => {
    const f = seed([usage("u1", MILK)]);

    await recordCogsAdjustment(
      db(f),
      {
        amountFils: 500,
        effectiveOn: "2026-07-20",
        reason: "Late invoice",
        inventoryItemId: MILK,
      },
      "owner-1",
    );

    const report = await getItemCostReport(db(f), JULY);
    const line = report.lines.find((l) => l.inventoryItemId === MILK)!;

    expect(line.adjustmentsFils).toBe(500);
    expect(line.cogsFils).toBe(1500);
    // The sold figure stays what the ledger actually recorded.
    expect(line.soldFils).toBe(1000);
    expect(report.unattributedAdjustmentsFils).toBe(0);
  });

  it("keeps a shop-wide adjustment out of the per-item rows", async () => {
    const f = seed([usage("u1", MILK)]);

    await recordCogsAdjustment(
      db(f),
      { amountFils: 500, effectiveOn: "2026-07-20", reason: "Stocktake gap" },
      "owner-1",
    );

    const report = await getItemCostReport(db(f), JULY);

    expect(report.unattributedAdjustmentsFils).toBe(500);
    expect(report.lines.every((l) => l.adjustmentsFils === 0)).toBe(true);
  });

  it("does not let a found-stock gain shrink everyone else's share", async () => {
    const f = seed([
      usage("u1", MILK, { cogs_fils: 1000 }),
      usage("u2", CUPS, {
        source_type: "count",
        source_id: "c1",
        cogs_fils: -400,
        qty_base: -40,
        usage_class: "overage",
      }),
    ]);

    const report = await getItemCostReport(db(f), JULY);

    expect(report.totalFils).toBe(1000);
    expect(
      report.lines.find((l) => l.inventoryItemId === MILK)!.sharePct,
    ).toBeCloseTo(100, 5);
  });
});
