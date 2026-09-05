import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { getProfitReport } from "@/services/profit";
import {
  recordCogsAdjustment,
  removeCogsAdjustment,
  getCogsAdjustments,
} from "@/services/cogs-adjustments";
import { resolvePeriod } from "@/lib/dates";

/**
 * A manual COGS adjustment covers cost the usage ledger never saw — a late
 * supplier invoice, a price correction. It is value-only: it moves the
 * reported cost of goods and nothing else.
 */

const db = (f: FakeDb) => f as unknown as SupabaseClient;

const JULY = resolvePeriod("2026-07-01", "2026-07-31");
const AUGUST = resolvePeriod("2026-08-01", "2026-08-31");
const OWNER = "owner-1";
const ITEM = "item1";

function seed(): FakeDb {
  return makeFakeDb({
    daily_closings: [
      {
        id: "c1",
        report_date: "2026-07-10",
        status: "approved",
        total_orders: 10,
        discount_fils: 0,
        cash_sales_fils: 30000,
        cash_orders: 10,
        card_sales_fils: 0,
        card_orders: 0,
        benefitpay_sales_fils: 0,
        benefitpay_orders: 0,
        delivery_sales_fils: 0,
        gross_sales_fils: 30000,
        cash_counted_fils: 30000,
        cash_expected_fils: 30000,
        cash_variance_fils: 0,
      },
    ],
    daily_closing_delivery_lines: [],
    delivery_platforms: [],
    inventory_usage: [
      {
        id: "u1",
        occurred_on: "2026-07-10",
        source_type: "pos_import",
        source_id: "imp1",
        inventory_item_id: ITEM,
        product_id: "prod1",
        product_group_id: "g1",
        product_group_name: "Menu",
        qty_base: 100,
        cogs_fils: 8000,
        usage_class: "sold",
        reclassified_from_id: null,
        created_at: "2026-07-10T00:00:00Z",
      },
    ],
    inventory_items: [
      {
        id: ITEM,
        name: "Milk",
        base_unit: "ml",
        stock_unit: "L",
        base_per_stock: 1000,
        status: "approved",
        stock_base_qty: 0,
        stock_value_fils: 0,
      },
    ],
    products: [{ id: "prod1", name: "Latte", group_id: "g1", status: "approved" }],
    pos_imports: [],
    pos_sales_rows: [],
    complimentary_logs: [],
    expenses: [],
    expense_lines: [],
    settlements: [],
    settlement_payments: [],
    cash_movements: [],
    cogs_adjustments: [],
  });
}

const LATE_INVOICE = {
  amountFils: 5000,
  effectiveOn: "2026-07-15",
  reason: "Late invoice from the milk supplier",
};

describe("a manual COGS adjustment", () => {
  it("moves COGS and net profit by exactly its amount", async () => {
    const f = seed();
    const before = await getProfitReport(db(f), JULY);

    await recordCogsAdjustment(db(f), LATE_INVOICE, OWNER);

    const after = await getProfitReport(db(f), JULY);
    expect(after.cogs.totalFils).toBe(before.cogs.totalFils + 5000);
    expect(after.summary.netProfitFils).toBe(
      before.summary.netProfitFils - 5000,
    );
    expect(after.summary.grossProfitFils).toBe(
      before.summary.grossProfitFils - 5000,
    );
  });

  it("stays separate from the ledger figures it sits beside", async () => {
    const f = seed();
    await recordCogsAdjustment(db(f), LATE_INVOICE, OWNER);

    const report = await getProfitReport(db(f), JULY);
    // The derived numbers still say only what the ledger knows.
    expect(report.cogs.ledgerFils).toBe(8000);
    expect(report.cogs.adjustmentsFils).toBe(5000);
    expect(report.cogs.byItem.reduce((s, i) => s + i.cogsFils, 0)).toBe(8000);
    expect(report.cogs.totalFils).toBe(13000);
  });

  it("does not touch stock or the usage ledger", async () => {
    const f = seed();
    const item = { ...f.tables.inventory_items[0] };
    const usage = { ...f.tables.inventory_usage[0] };

    await recordCogsAdjustment(db(f), LATE_INVOICE, OWNER);

    expect(f.tables.inventory_items[0]).toEqual(item);
    expect(f.tables.inventory_usage[0]).toEqual(usage);
    expect(f.tables.inventory_usage.length).toBe(1);
  });

  it("reverses exactly when deleted", async () => {
    const f = seed();
    const before = await getProfitReport(db(f), JULY);

    const adj = await recordCogsAdjustment(db(f), LATE_INVOICE, OWNER);
    await removeCogsAdjustment(db(f), adj.id);

    const after = await getProfitReport(db(f), JULY);
    expect(after.cogs.totalFils).toBe(before.cogs.totalFils);
    expect(after.summary.netProfitFils).toBe(before.summary.netProfitFils);
    expect(after.cogs.adjustmentsFils).toBe(0);
  });

  it("can correct downwards as well as up", async () => {
    const f = seed();

    await recordCogsAdjustment(
      db(f),
      { ...LATE_INVOICE, amountFils: -2000, reason: "Double-counted delivery" },
      OWNER,
    );

    const report = await getProfitReport(db(f), JULY);
    expect(report.cogs.totalFils).toBe(6000);
  });

  it("lands in the period its business date says, not the one it was typed in", async () => {
    const f = seed();

    await recordCogsAdjustment(db(f), LATE_INVOICE, OWNER);

    expect((await getProfitReport(db(f), JULY)).cogs.adjustmentsFils).toBe(5000);
    expect((await getProfitReport(db(f), AUGUST)).cogs.adjustmentsFils).toBe(0);
  });

  it("lists the period's adjustments newest first", async () => {
    const f = seed();
    await recordCogsAdjustment(db(f), LATE_INVOICE, OWNER);
    await recordCogsAdjustment(
      db(f),
      { ...LATE_INVOICE, effectiveOn: "2026-07-25", reason: "Cup price rise" },
      OWNER,
    );

    const rows = await getCogsAdjustments(db(f), JULY);
    expect(rows.map((r) => r.effectiveOn)).toEqual(["2026-07-25", "2026-07-15"]);
  });
});
