import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { getProfitReport } from "@/services/profit";
import { listUsageBetween } from "@/repositories/inventory-usage";
import { resolvePeriod } from "@/lib/dates";
import { PAGE_SIZE } from "@/repositories/paged";

/**
 * Regression test for the defect that made the Profit Report wrong.
 *
 * `inventory_usage` is read unpaged nowhere any more. Read unpaged against the
 * PostgREST `max_rows` cap it returned the first 1,000 rows with no error, so
 * COGS stopped partway through the period and profit was overstated — on the
 * audited snapshot by 1,387.936 BHD across 8,567 rows.
 *
 * The figures here are a scaled stand-in for that shape, not the production
 * numbers: what matters is that every row is counted whatever the row count.
 */

const db = (f: FakeDb) => f as unknown as SupabaseClient;
const PERIOD = resolvePeriod("2026-08-01", "2026-12-03");

/** One day's worth of ledger rows, spread across the period like real data. */
function usageRows(count: number, cogsEach: number, sourceType = "pos_import") {
  return Array.from({ length: count }, (_, i) => ({
    id: `u-${sourceType}-${String(i).padStart(6, "0")}`,
    // Walk forward a day at a time so later rows carry later dates, as in
    // production — this is what made the truncation cut the period in half.
    occurred_on: new Date(Date.UTC(2026, 7, 1 + Math.floor(i / 70)))
      .toISOString()
      .slice(0, 10),
    source_type: sourceType,
    source_id: `src-${Math.floor(i / 70)}`,
    inventory_item_id: `item-${i % 69}`,
    product_id: `prod-${i % 151}`,
    product_group_id: "g1",
    product_group_name: "Menu",
    qty_base: 10,
    cogs_fils: cogsEach,
  }));
}

describe("Profit Report over a ledger larger than one page", () => {
  it("sums COGS across every page, not just the first 1,000 rows", async () => {
    const ROWS = 8567; // the audited period's row count
    const COGS_EACH = 173;
    const f = makeFakeDb({
      daily_closings: [
        {
          id: "c1",
          report_date: "2026-08-15",
          status: "approved",
          total_orders: 2313,
          discount_fils: 0,
          cash_sales_fils: 418900,
          cash_orders: 800,
          card_sales_fils: 0,
          card_orders: 0,
          benefitpay_sales_fils: 0,
          benefitpay_orders: 0,
          delivery_sales_fils: 0,
          gross_sales_fils: 418900,
          cash_counted_fils: 418900,
          cash_expected_fils: 418900,
          cash_variance_fils: 0,
        },
      ],
      inventory_usage: usageRows(ROWS, COGS_EACH),
    });

    const report = await getProfitReport(db(f), PERIOD);

    expect(report.cogs.totalFils).toBe(ROWS * COGS_EACH);
    // The pre-fix behaviour, stated explicitly so a regression is unmistakable.
    expect(report.cogs.totalFils).not.toBe(PAGE_SIZE * COGS_EACH);

    // Gross profit follows COGS, so it must reflect the whole ledger too.
    expect(report.summary.grossProfitFils).toBe(418900 - ROWS * COGS_EACH);
  });

  it("counts waste and count shrinkage beyond the cap as losses", async () => {
    // Losses live in the same table, so they truncated with COGS: on the
    // audited snapshot they read 0 against a true 121.779 BHD.
    const f = makeFakeDb({
      daily_closings: [],
      inventory_usage: [
        ...usageRows(1000, 100, "pos_import"),
        ...usageRows(40, 250, "waste"),
        ...usageRows(60, 300, "count"),
      ],
    });

    const report = await getProfitReport(db(f), PERIOD);

    expect(report.cogs.totalFils).toBe(1000 * 100);
    expect(report.losses.wasteFils).toBe(40 * 250);
    expect(report.losses.countShrinkFils).toBe(60 * 300);
    expect(report.losses.totalFils).toBe(10000 + 18000);
  });

  it("still honours the period bounds when paging", async () => {
    const inside = usageRows(1200, 50);
    const outside = [
      { ...inside[0], id: "before", occurred_on: "2026-07-31" },
      { ...inside[0], id: "after", occurred_on: "2026-12-03" }, // toExclusive
    ];
    const f = makeFakeDb({
      daily_closings: [],
      inventory_usage: [...inside, ...outside],
    });

    const rows = await listUsageBetween(db(f), "2026-08-01", "2026-12-03");

    expect(rows).toHaveLength(1200);
    expect(rows.some((r) => r.id === "before" || r.id === "after")).toBe(false);
  });

  it("attributes every page's rows to products and items", async () => {
    const f = makeFakeDb({
      daily_closings: [],
      products: Array.from({ length: 151 }, (_, i) => ({
        id: `prod-${i}`,
        name: `Product ${i}`,
      })),
      inventory_items: Array.from({ length: 69 }, (_, i) => ({
        id: `item-${i}`,
        name: `Item ${i}`,
        base_unit: "g",
      })),
      inventory_usage: usageRows(3000, 20),
    });

    const report = await getProfitReport(db(f), PERIOD);

    // Attribution must cover the full 3,000 rows, not one page of them.
    expect(report.cogs.byProduct.reduce((s, p) => s + p.cogsFils, 0)).toBe(60000);
    expect(report.cogs.byItem.reduce((s, i) => s + i.cogsFils, 0)).toBe(60000);
    expect(report.cogs.byProduct).toHaveLength(151);
    expect(report.cogs.byItem).toHaveLength(69);
    expect(report.cogs.unattributedFils).toBe(0);
  });
});
