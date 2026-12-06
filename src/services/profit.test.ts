import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { getProfitReport } from "@/services/profit";
import { resolvePeriod } from "@/lib/dates";
import { channelProfitFromReport } from "@/lib/calculations/channel-profit";

const PERIOD = resolvePeriod("2026-07-01", "2026-07-31");

const closing = (id: string, date: string, over: Record<string, unknown> = {}) => ({
  id,
  report_date: date,
  status: "approved",
  total_orders: 10,
  discount_fils: 0,
  cash_sales_fils: 10000,
  cash_orders: 4,
  card_sales_fils: 20000,
  card_orders: 4,
  benefitpay_sales_fils: 0,
  benefitpay_orders: 0,
  delivery_sales_fils: 5000,
  net_sales_fils: 35000,
  cash_counted_fils: 10000,
  cash_expected_fils: 10000,
  cash_variance_fils: 0,
  ...over,
});

function seedDb(): FakeDb {
  return makeFakeDb({
    daily_closings: [
      closing("c1", "2026-07-10"),
      closing("c2", "2026-07-31"),
      // Outside the period — must be excluded by [from, to).
      closing("c3", "2026-08-01"),
      // Pending closings never count as revenue.
      closing("c4", "2026-07-12", { status: "needs_review" }),
    ],
    daily_closing_delivery_lines: [
      { id: "dl1", closing_id: "c1", platform_id: "plat1", sales_fils: 5000, orders: 2 },
      { id: "dl2", closing_id: "c2", platform_id: "plat1", sales_fils: 5000, orders: 2 },
    ],
    delivery_platforms: [
      { id: "plat1", name: "Talabat", commission_bps: 2000, fixed_fee_fils: 0, active: true },
    ],
    inventory_usage: [
      {
        id: "u1",
        occurred_on: "2026-07-10",
        source_type: "pos_import",
        source_id: "imp1",
        inventory_item_id: "item1",
        product_id: "prod1",
        product_group_id: "g1",
        product_group_name: "Menu",
        qty_base: 2000,
        cogs_fils: 4000,
      },
      {
        id: "u2",
        occurred_on: "2026-07-10",
        source_type: "pos_import",
        source_id: "imp1",
        inventory_item_id: "item1",
        product_id: "prod2",
        product_group_id: "g2",
        product_group_name: "Staff",
        qty_base: 500,
        cogs_fils: 1000,
      },
      // Backfilled row from before per-product tracking.
      {
        id: "u3",
        occurred_on: "2026-07-05",
        source_type: "pos_import",
        source_id: "imp0",
        inventory_item_id: "item1",
        product_id: null,
        product_group_id: null,
        product_group_name: null,
        qty_base: 250,
        cogs_fils: 500,
      },
      // Waste + count losses.
      {
        id: "u4",
        occurred_on: "2026-07-11",
        source_type: "waste",
        source_id: "w1",
        inventory_item_id: "item1",
        product_id: null,
        qty_base: 100,
        cogs_fils: 200,
      },
      {
        id: "u5",
        occurred_on: "2026-07-12",
        source_type: "count",
        source_id: "cnt1",
        inventory_item_id: "item1",
        product_id: null,
        qty_base: 50,
        cogs_fils: 300,
      },
      // Outside the period.
      {
        id: "u6",
        occurred_on: "2026-08-01",
        source_type: "pos_import",
        source_id: "imp9",
        inventory_item_id: "item1",
        product_id: "prod1",
        qty_base: 999,
        cogs_fils: 9999,
      },
    ],
    pos_imports: [
      {
        id: "imp1",
        report_type: "sales_by_item",
        branch: "Rush",
        report_date: "2026-07-10",
        status: "processed",
        inventory_deducted: true,
      },
    ],
    pos_sales_rows: [
      {
        id: "sr1",
        import_id: "imp1",
        pos_item_id: 1,
        pos_item_name: "Latte",
        qty_sold: 20,
        amount_fils: 28000,
        product_id: "prod1",
        status: "mapped",
      },
      {
        id: "sr2",
        import_id: "imp1",
        pos_item_id: 2,
        pos_item_name: "Staff Drink",
        qty_sold: 5,
        amount_fils: 0,
        product_id: "prod2",
        status: "mapped",
      },
    ],
    products: [
      { id: "prod1", name: "Latte", price_fils: 1400, group_id: "g1", status: "approved" },
      { id: "prod2", name: "Staff Drink", price_fils: 0, group_id: "g2", status: "approved" },
    ],
    inventory_items: [
      {
        id: "item1",
        name: "Milk",
        base_unit: "ml",
        stock_unit: "L",
        base_per_stock: 1000,
        purchase_unit: "carton",
        units_per_purchase: 12,
        expiry: "optional",
        tracks_open: false,
        min_base_qty: 0,
        safety_days: 0,
        stock_base_qty: 1000,
        stock_value_fils: 2000,
        last_unit_cost_fils: 2,
        default_cost_fils: 2,
        costing_method: "weighted_average",
        status: "approved",
      },
    ],
    complimentary_logs: [
      {
        id: "comp1",
        description: "Latte",
        amount_fils: 1400,
        cost_fils: 400,
        reason: "customer_goodwill",
        product_id: "prod1",
        occurred_at: "2026-07-15T10:00:00Z",
        status: "approved",
      },
      {
        id: "comp2",
        description: "Latte",
        amount_fils: 1400,
        cost_fils: 400,
        reason: "customer_goodwill",
        product_id: "prod1",
        occurred_at: "2026-07-16T10:00:00Z",
        status: "needs_review", // pending — excluded
      },
    ],
    expenses: [
      { id: "e1", recognised_on: "2026-07-08", method: "Cash", account: "register", total_fils: 3000 },
      { id: "e2", recognised_on: "2026-08-02", method: "Cash", account: "register", total_fils: 7777 },
    ],
    expense_lines: [
      { id: "el1", expense_id: "e1", category: "Rent", amount_fils: 2000 },
      { id: "el2", expense_id: "e1", category: "Supplies", amount_fils: 1000 },
      { id: "el3", expense_id: "e2", category: "Rent", amount_fils: 7777 },
    ],
    settlements: [
      {
        id: "s1",
        channel: "delivery",
        platform: "Talabat",
        period_label: "2026-07-10",
        expected_fils: 4000,
        accrued_fee_fils: 1000,
        gross_fils: 5000,
        sales_date: "2026-07-10",
        status: "pending",
        auto_created: true,
      },
      {
        id: "s2",
        channel: "card",
        period_label: "2026-07-10",
        expected_fils: 20000,
        accrued_fee_fils: null,
        gross_fils: 20000,
        sales_date: "2026-07-10",
        status: "pending",
        auto_created: true,
      },
    ],
    settlement_payments: [
      {
        id: "sp1",
        channel: "card",
        kind: "commission",
        amount_fils: 600,
        period_from: "2026-07-01",
        period_to: "2026-07-15",
        fee_type: "Processing fee",
        fee_kind: "processing",
      },
      // Delivery recorded commission must NOT double-count with the accrual.
      {
        id: "sp2",
        channel: "delivery",
        platform: "Talabat",
        kind: "commission",
        amount_fils: 950,
        period_from: "2026-07-01",
        period_to: "2026-07-15",
        fee_type: "Commission",
        fee_kind: "order_commission",
      },
    ],
    cash_movements: [
      {
        id: "m1",
        direction: "in",
        reason: "Balance adjustment",
        amount_fils: 800,
        method: "Cash",
        occurred_on: "2026-07-20",
        affects_pl: true,
        account: "register",
        source_type: "balance_adjustment",
        source_id: "adj1",
      },
      // Expense-posted movement: affects_pl but already counted via expenses.
      {
        id: "m2",
        direction: "out",
        reason: "Expense — Cash",
        amount_fils: 3000,
        method: "Cash",
        occurred_on: "2026-07-08",
        affects_pl: true,
        account: "register",
        source_type: "expense",
        source_id: "e1",
      },
    ],
  });
}

const asClient = (db: FakeDb) => db as unknown as SupabaseClient;

describe("getProfitReport", () => {
  it("aggregates revenue from approved closings inside [from, to) only", async () => {
    const report = await getProfitReport(asClient(seedDb()), PERIOD);

    expect(report.revenue.closingsCount).toBe(2); // c1 + c2; c3 out of range, c4 pending
    expect(report.revenue.netSalesFils).toBe(70000);
    expect(report.revenue.methods.find((m) => m.key === "card")!.salesFils).toBe(40000);
    expect(report.revenue.deliveryPlatforms).toEqual([
      { platformId: "plat1", name: "Talabat", salesFils: 10000, orders: 4 },
    ]);
    expect(report.revenue.daysInPeriod).toBe(31);
  });

  it("breaks COGS down by product and group, summing exactly to the total", async () => {
    const report = await getProfitReport(asClient(seedDb()), PERIOD);

    expect(report.cogs.totalFils).toBe(4000 + 1000 + 500); // u1 + u2 + backfill u3
    expect(report.cogs.unattributedFils).toBe(500);

    const groupSum = report.cogs.byGroup.reduce((s, g) => s + g.cogsFils, 0);
    expect(groupSum).toBe(report.cogs.totalFils);
    expect(report.cogs.byGroup.find((g) => g.name === "Staff")!.cogsFils).toBe(1000);

    const latte = report.cogs.byProduct.find((p) => p.productId === "prod1")!;
    expect(latte.cogsFils).toBe(4000);
    expect(latte.unitsSold).toBe(20);
    expect(latte.salesFils).toBe(28000);
    expect(latte.groupName).toBe("Menu");
  });

  it("computes the P&L rollup without double-counting comp cost, expenses, or delivery fees", async () => {
    const report = await getProfitReport(asClient(seedDb()), PERIOD);

    // Comp cost is an "of which" inside COGS.
    expect(report.cogs.complimentaryCostFils).toBe(400); // approved log only
    expect(report.cogs.complimentaryValueFils).toBe(1400);

    // Fees: delivery accrual (1000) + card recorded (600); the recorded
    // delivery entry (950) is excluded — the accrual already covers it.
    expect(report.fees.deliveryCommissionFils).toBe(1000);
    expect(report.fees.recordedFeesFils).toBe(600);

    // Expenses in period only; expense cash movement not counted again.
    expect(report.expensesTotalFils).toBe(3000);
    expect(report.otherPl.netFils).toBe(800);

    // Losses from waste + count shrinkage.
    expect(report.losses.totalFils).toBe(200 + 300);

    const s = report.summary;
    expect(s.grossProfitFils).toBe(70000 - 5500);
    expect(s.netProfitFils).toBe(
      70000 - 5500 - 3000 - 1600 - 500 + 800,
    );

    // Comp cost must not change the rollup: zero it and re-run.
    const db2 = seedDb();
    db2.tables.complimentary_logs[0].cost_fils = 0;
    const report2 = await getProfitReport(asClient(db2), PERIOD);
    expect(report2.summary.netProfitFils).toBe(s.netProfitFils);
  });
});

/**
 * The double-counting guard for requirement 7.
 *
 * `costingVariance` is surfaced so the owner can tie the Profit page back to the
 * basis the consumption was originally recorded on. It must never be subtracted
 * as well: the restated cost inside `cogsFils` and `lossesFils` already carries
 * the whole correction.
 *
 * The identity below is the test. It fails if anything in the rollup deducts
 * the variance a second time, and it also fails if any read path reaches past
 * `effectiveCogsFils` to the raw column — because then one figure would move
 * and the other would not.
 */
describe("a restatement moves the main Profit Report, exactly once", () => {
  /** The same seed, with item1's POS and loss rows restated. */
  function seedRestated(): FakeDb {
    const f = seedDb();
    // Restated to a cheaper rate: 4000 -> 2000, 1000 -> 500, 500 -> 250 on the
    // POS rows; 200 -> 100 waste and 300 -> 150 count. Original preserved.
    const restated: Record<string, [number, number]> = {
      u1: [4000, 2000],
      u2: [1000, 500],
      u3: [500, 250],
      u4: [200, 100],
      u5: [300, 150],
    };
    for (const row of f.tables.inventory_usage) {
      const pair = restated[row.id as string];
      if (!pair) continue;
      row.original_cogs_fils = pair[0];
      row.restated_cogs_fils = pair[1];
      row.restatement_id = "rst-1";
    }
    return f;
  }

  it("reports the restated cost on the normal Profit page, not in a side report", async () => {
    const original = await getProfitReport(asClient(seedDb()), PERIOD);
    const report = await getProfitReport(asClient(seedRestated()), PERIOD);

    // COGS and losses are the CORRECTED figures, here, on the owner's own page.
    expect(original.cogs.totalFils).toBe(5500);
    expect(report.cogs.totalFils).toBe(2750);
    expect(original.losses.totalFils).toBe(500);
    expect(report.losses.totalFils).toBe(250);
  });

  it("netProfit(restated) − netProfit(original) === costingVariance, to the fil", async () => {
    const original = await getProfitReport(asClient(seedDb()), PERIOD);
    const report = await getProfitReport(asClient(seedRestated()), PERIOD);

    const variance = report.summary.costingVarianceFils;
    // 2750 saved on COGS + 250 on losses.
    expect(variance).toBe(3000);
    expect(
      report.summary.netProfitFils - original.summary.netProfitFils,
    ).toBe(variance);
    // And the report says so itself, so the owner can read both bases.
    expect(report.summary.netProfitOnOriginalBasisFils).toBe(
      original.summary.netProfitFils,
    );
  });

  it("attributes the restated cost per product, group and item consistently", async () => {
    const report = await getProfitReport(asClient(seedRestated()), PERIOD);
    const byProduct = report.cogs.byProduct.reduce((s, p) => s + p.cogsFils, 0);
    const byGroup = report.cogs.byGroup.reduce((s, g) => s + g.cogsFils, 0);
    const byItem = report.cogs.byItem.reduce((s, i) => s + i.cogsFils, 0);
    // Every breakdown adds up to the same corrected total. A breakdown left on
    // the raw column would show 5500 beside a headline of 2750.
    expect(byGroup).toBe(2750);
    expect(byItem).toBe(2750);
    expect(byProduct + report.cogs.unattributedFils).toBe(2750);
  });

  it("reports how much of the period was restated, and the original basis", async () => {
    const report = await getProfitReport(asClient(seedRestated()), PERIOD);
    expect(report.costing.restatedRowCount).toBe(5);
    expect(report.costing.restatedItemCount).toBe(1);
    expect(report.costing.originalCogsFils).toBe(5500);
    expect(report.costing.originalLossesFils).toBe(500);
    expect(report.costing.varianceFils).toBe(3000);
  });

  it("reports a zero variance when nothing is restated", async () => {
    const report = await getProfitReport(asClient(seedDb()), PERIOD);
    expect(report.summary.costingVarianceFils).toBe(0);
    expect(report.summary.netProfitOnOriginalBasisFils).toBe(
      report.summary.netProfitFils,
    );
    expect(report.costing.restatedRowCount).toBe(0);
  });

  it("a restatement that costs MORE lowers profit by exactly the variance", async () => {
    const f = seedDb();
    for (const row of f.tables.inventory_usage) {
      if (row.id !== "u1") continue;
      row.original_cogs_fils = 4000;
      row.restated_cogs_fils = 16000; // the Fairy Dish Soap shape, 4x
      row.restatement_id = "rst-2";
    }
    const original = await getProfitReport(asClient(seedDb()), PERIOD);
    const report = await getProfitReport(asClient(f), PERIOD);

    expect(report.summary.costingVarianceFils).toBe(-12000);
    expect(
      report.summary.netProfitFils - original.summary.netProfitFils,
    ).toBe(-12000);
  });
});

/**
 * A fee belongs to the days it covers, not to the month its invoice happens to
 * end in. Before B4-4 the Profit report filtered recorded fees on `period_to`
 * alone, so a statement spanning a month end reduced one month's profit by the
 * whole fee and the other's by nothing — and a fee recorded with no dates at
 * all reduced nobody's.
 */
describe("recorded fees are apportioned across the months they cover", () => {
  function seedStraddling() {
    return makeFakeDb({
      daily_closings: [
        {
          id: "c-oct",
          business_date: "2026-10-15",
          status: "approved",
          total_orders: 10,
          discount_fils: 0,
          cash_sales_fils: 0,
          cash_orders: 0,
          card_sales_fils: 100000,
          card_orders: 10,
          benefitpay_sales_fils: 0,
          benefitpay_orders: 0,
          delivery_sales_fils: 0,
          net_sales_fils: 100000,
        },
        {
          id: "c-nov",
          business_date: "2026-11-15",
          status: "approved",
          total_orders: 10,
          discount_fils: 0,
          cash_sales_fils: 0,
          cash_orders: 0,
          card_sales_fils: 100000,
          card_orders: 10,
          benefitpay_sales_fils: 0,
          benefitpay_orders: 0,
          delivery_sales_fils: 0,
          net_sales_fils: 100000,
        },
      ],
      // One card statement, 25 Oct – 5 Nov: 7 days in October, 5 in November.
      settlement_payments: [
        {
          id: "sp-straddle",
          channel: "card",
          kind: "commission",
          amount_fils: 12000,
          period_from: "2026-10-25",
          period_to: "2026-11-05",
          fee_type: "Processing fee",
          fee_kind: "processing",
        },
      ],
    });
  }

  const OCT = resolvePeriod("2026-10-01", "2026-10-31");
  const NOV = resolvePeriod("2026-11-01", "2026-11-30");

  it("gives each month the days it owns", async () => {
    const oct = await getProfitReport(asClient(seedStraddling()), OCT);
    const nov = await getProfitReport(asClient(seedStraddling()), NOV);

    expect(oct.fees.recordedFeesFils).toBe(7000);
    expect(nov.fees.recordedFeesFils).toBe(5000);
  });

  it("never counts the fee twice or loses part of it", async () => {
    const oct = await getProfitReport(asClient(seedStraddling()), OCT);
    const nov = await getProfitReport(asClient(seedStraddling()), NOV);
    const both = await getProfitReport(
      asClient(seedStraddling()),
      resolvePeriod("2026-10-01", "2026-11-30"),
    );

    // Requirement 7, in both directions: the two months sum to the fee, and a
    // report covering both charges it once, not twice.
    expect(oct.fees.recordedFeesFils + nov.fees.recordedFeesFils).toBe(12000);
    expect(both.fees.recordedFeesFils).toBe(12000);
  });

  it("charges nothing to a month the statement does not touch", async () => {
    const sep = await getProfitReport(
      asClient(seedStraddling()),
      resolvePeriod("2026-09-01", "2026-09-30"),
    );
    expect(sep.fees.recordedFeesFils).toBe(0);
  });

  it("still keeps recorded delivery commission out of the accrual's way", async () => {
    // The guard that stops a delivery fee being counted both as the configured
    // accrual and as a recorded entry is independent of the apportionment, and
    // apportioning must not have opened it.
    const f = seedStraddling();
    f.tables.settlement_payments.push({
      id: "sp-delivery",
      channel: "delivery",
      platform: "Talabat",
      kind: "commission",
      amount_fils: 9000,
      period_from: "2026-10-01",
      period_to: "2026-10-31",
      fee_type: "Commission",
      fee_kind: "order_commission",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    });
    const oct = await getProfitReport(asClient(f), OCT);
    expect(oct.fees.recordedFeesFils).toBe(7000);
  });
});

/**
 * A platform charge that is not a per-order commission must reduce profit.
 *
 * Before B4-2 the P&L dropped EVERY recorded delivery commission entry, because
 * the per-order commission is already accrued at EOD. That was right for the
 * commission and wrong for everything else: with nowhere else to put them, a
 * Talabat subscription, a marketing fee and merchant-funded discounts were all
 * recorded as delivery "commission" — and 236,392 fils of recorded Talabat and
 * Beanz charges reduced profit by nothing at all.
 */
describe("typed platform fees reach the P&L — except the one that is accrued", () => {
  const PERIOD_OCT = resolvePeriod("2026-10-01", "2026-10-31");

  function seedFees(entries: Record<string, unknown>[]) {
    return makeFakeDb({
      daily_closings: [
        {
          id: "c1",
          report_date: "2026-10-15",
          status: "approved",
          total_orders: 10,
          discount_fils: 0,
          cash_sales_fils: 0,
          cash_orders: 0,
          card_sales_fils: 0,
          card_orders: 0,
          benefitpay_sales_fils: 0,
          benefitpay_orders: 0,
          delivery_sales_fils: 100000,
          net_sales_fils: 100000,
        },
      ],
      settlements: [
        {
          id: "s1",
          channel: "delivery",
          platform: "Talabat",
          period_label: "2026-10-15",
          sales_date: "2026-10-15",
          expected_fils: 75000,
          accrued_fee_fils: 25000,
          received_fee_fils: null,
          actual_fils: null,
          received_on: null,
          gross_fils: 100000,
          source_closing_id: "c1",
          auto_created: true,
          status: "pending",
        },
      ],
      settlement_payments: entries,
    });
  }

  const feeRow = (over: Record<string, unknown>) => ({
    id: `f-${Math.random().toString(36).slice(2)}`,
    channel: "delivery",
    platform: "Talabat",
    kind: "commission",
    period_from: "2026-10-01",
    period_to: "2026-10-31",
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    ...over,
  });

  it("counts a monthly subscription", async () => {
    // The owner's real Talabat charge: 25.000 BHD a month, previously invisible.
    const report = await getProfitReport(
      asClient(
        seedFees([feeRow({ amount_fils: 25000, fee_kind: "subscription" })]),
      ),
      PERIOD_OCT,
    );
    expect(report.fees.recordedFeesFils).toBe(25000);
    expect(report.fees.totalFils).toBe(25000 + 25000);
  });

  it("counts marketing and merchant-funded discounts", async () => {
    const report = await getProfitReport(
      asClient(
        seedFees([
          feeRow({ amount_fils: 8000, fee_kind: "marketing" }),
          feeRow({ amount_fils: 3000, fee_kind: "promo_funded" }),
        ]),
      ),
      PERIOD_OCT,
    );
    expect(report.fees.recordedFeesFils).toBe(11000);
  });

  it("still does not count a recorded per-order commission twice", async () => {
    // The accrual is 25 000. Recording the platform's own commission line as
    // well must not make it 50 000 — requirement 7.
    const report = await getProfitReport(
      asClient(
        seedFees([feeRow({ amount_fils: 25000, fee_kind: "order_commission" })]),
      ),
      PERIOD_OCT,
    );
    expect(report.fees.deliveryCommissionFils).toBe(25000);
    expect(report.fees.recordedFeesFils).toBe(0);
    expect(report.fees.totalFils).toBe(25000);
    // And it is shown, so adding the statement up by hand reconciles.
    expect(report.fees.reconcilingOnlyFils).toBe(25000);
  });

  it("breaks the fees out by kind, summing to the recorded total", async () => {
    const report = await getProfitReport(
      asClient(
        seedFees([
          feeRow({ amount_fils: 25000, fee_kind: "subscription" }),
          feeRow({ amount_fils: 8000, fee_kind: "marketing" }),
          feeRow({ amount_fils: 25000, fee_kind: "order_commission" }),
        ]),
      ),
      PERIOD_OCT,
    );
    expect(report.fees.recordedFeesByKind).toEqual([
      { kind: "subscription", amountFils: 25000 },
      { kind: "marketing", amountFils: 8000 },
    ]);
    const summed = report.fees.recordedFeesByKind.reduce(
      (a, b) => a + b.amountFils,
      0,
    );
    expect(summed).toBe(report.fees.recordedFeesFils);
  });

  it("lowers net profit by the newly visible charges, once", async () => {
    const without = await getProfitReport(asClient(seedFees([])), PERIOD_OCT);
    const withFee = await getProfitReport(
      asClient(
        seedFees([feeRow({ amount_fils: 25000, fee_kind: "subscription" })]),
      ),
      PERIOD_OCT,
    );
    expect(without.summary.netProfitFils - withFee.summary.netProfitFils).toBe(
      25000,
    );
  });

  it("counts a card processing fee as it always did", async () => {
    const report = await getProfitReport(
      asClient(
        seedFees([
          feeRow({
            channel: "card",
            platform: null,
            amount_fils: 4000,
            fee_kind: "processing",
          }),
        ]),
      ),
      PERIOD_OCT,
    );
    expect(report.fees.recordedFeesFils).toBe(4000);
  });
});

/*
 * B5-3: two figures are shown on the Profit page but are deliberately absent
 * from the rollup. Both were previously undocumented, which is how a later
 * reader "fixes" one by adding it in. These tests fail if either ever reaches
 * net profit, in whichever direction.
 */
describe("disclosure-only figures stay out of the rollup", () => {
  const plainDay = (over: Record<string, unknown> = {}) => ({
    daily_closings: [closing("d1", "2026-07-10", over)],
    daily_closing_delivery_lines: [],
    delivery_platforms: [],
    inventory_usage: [],
    expenses: [],
    expense_lines: [],
    complimentary_logs: [],
    settlements: [],
    settlement_payments: [],
    cash_movements: [],
    cost_restatements: [],
  });

  async function reportFor(over: Record<string, unknown> = {}) {
    const db = makeFakeDb(plainDay(over));
    return getProfitReport(db as unknown as SupabaseClient, PERIOD);
  }

  it("a discount does not change net profit", async () => {
    // Same tendered money, same costs; one day gave 5.000 BHD away at the till.
    const without = await reportFor({ discount_fils: 0 });
    const with5 = await reportFor({ discount_fils: 5000 });

    expect(with5.revenue.discountFils).toBe(5000);
    expect(without.revenue.discountFils).toBe(0);
    // The figure the owner is judged on must be identical.
    expect(with5.summary.netProfitFils).toBe(without.summary.netProfitFils);
    expect(with5.summary.netSalesFils).toBe(without.summary.netSalesFils);
  });

  it("revenue is the tendered total, with the discount neither added nor subtracted", async () => {
    const report = await reportFor({ discount_fils: 5000 });
    // cash 10,000 + card 20,000 + delivery 5,000 = 35,000 tendered.
    expect(report.revenue.netSalesFils).toBe(35000);
    expect(report.revenue.netSalesFils + report.revenue.discountFils).not.toBe(
      report.summary.netSalesFils,
    );
    expect(report.revenue.netSalesFils - report.revenue.discountFils).not.toBe(
      report.summary.netSalesFils,
    );
  });

  it("a cash shortage does not change net profit", async () => {
    // 3.000 BHD missing from the drawer. Whether that is a loss is the owner's
    // call through a reconciliation, which posts a tagged movement of its own.
    const square = await reportFor({
      cash_counted_fils: 10000,
      cash_variance_fils: 0,
    });
    const short = await reportFor({
      cash_counted_fils: 7000,
      cash_variance_fils: -3000,
    });

    expect(short.revenue.cashVarianceFils).toBe(-3000);
    expect(short.summary.netProfitFils).toBe(square.summary.netProfitFils);
  });

  it("a cash overage does not change net profit either", async () => {
    const square = await reportFor({ cash_variance_fils: 0 });
    const over = await reportFor({
      cash_counted_fils: 12500,
      cash_variance_fils: 2500,
    });

    expect(over.revenue.cashVarianceFils).toBe(2500);
    expect(over.summary.netProfitFils).toBe(square.summary.netProfitFils);
  });

  it("an uncounted drawer contributes no variance and no profit effect", async () => {
    const counted = await reportFor({ cash_variance_fils: 0 });
    const uncounted = await reportFor({
      cash_counted_fils: null,
      cash_variance_fils: null,
    });

    expect(uncounted.revenue.cashVarianceFils).toBe(0);
    expect(uncounted.revenue.countedClosingsCount).toBe(0);
    expect(counted.revenue.countedClosingsCount).toBe(1);
    expect(uncounted.summary.netProfitFils).toBe(counted.summary.netProfitFils);
  });

  it("the rollup is exactly its six components, leaving no room for either", async () => {
    // Stated as an identity rather than a fixture total: if a seventh term is
    // ever added to netProfitFils, this fails whatever the numbers are.
    const r = await reportFor({ discount_fils: 5000, cash_variance_fils: -3000 });
    const { summary } = r;
    expect(summary.netProfitFils).toBe(
      summary.netSalesFils -
        summary.cogsFils -
        summary.expensesFils -
        summary.feesFils -
        summary.lossesFils +
        summary.otherPlNetFils,
    );
  });
});

/*
 * B6-2: the per-channel comparison is built from the Profit report itself, so
 * the two can never disagree about what a fee was. These assert that, against
 * the full fixture rather than a hand-made one.
 */
describe("per-channel profitability agrees with the report it came from", () => {
  it("never deducts a fee the P&L did not, or misses one it did", async () => {
    const db = seedDb();
    const report = await getProfitReport(
      db as unknown as SupabaseClient,
      PERIOD,
    );
    const channels = channelProfitFromReport(report);
    expect(channels.totals.feesFils).toBe(report.fees.totalFils);
  });

  it("splits exactly the revenue the report recognised", async () => {
    const db = seedDb();
    const report = await getProfitReport(
      db as unknown as SupabaseClient,
      PERIOD,
    );
    const channels = channelProfitFromReport(report);
    expect(channels.totals.grossFils).toBe(report.revenue.netSalesFils);
  });

  it("counts a platform's orders once, not twice via the delivery row", async () => {
    const db = seedDb();
    const report = await getProfitReport(
      db as unknown as SupabaseClient,
      PERIOD,
    );
    const channels = channelProfitFromReport(report);
    expect(channels.totals.orders).toBe(report.revenue.totalOrders);
    expect(channels.lines.some((l) => l.key === "delivery")).toBe(false);
  });

  it("estimates cost at the shop's own rate, and says it is the shop's rate", async () => {
    const db = seedDb();
    const report = await getProfitReport(
      db as unknown as SupabaseClient,
      PERIOD,
    );
    const channels = channelProfitFromReport(report);
    expect(channels.cogsRateBps).toBe(
      Math.round((report.cogs.totalFils / report.revenue.netSalesFils) * 10000),
    );
  });
});
