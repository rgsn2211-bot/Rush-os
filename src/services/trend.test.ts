import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb } from "@/test-stubs/fake-supabase";
import { getTrend } from "@/services/trend";

const closing = (date: string, salesFils: number, orders: number) => ({
  id: `c-${date}`,
  report_date: date,
  status: "approved",
  total_orders: orders,
  discount_fils: 0,
  cash_sales_fils: salesFils,
  cash_orders: orders,
  card_sales_fils: 0,
  card_orders: 0,
  benefitpay_sales_fils: 0,
  benefitpay_orders: 0,
  delivery_sales_fils: 0,
  net_sales_fils: salesFils,
  cash_counted_fils: salesFils,
  cash_expected_fils: salesFils,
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
  pos_imports: [],
  inventory_usage: [],
};

describe("getTrend", () => {
  it("puts each closing in its own month and orders them oldest first", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        closing("2026-09-15", 100000, 50),
        closing("2026-10-15", 200000, 80),
        closing("2026-11-15", 300000, 120),
      ],
    });

    // Ends on the last day of November, so all three months are whole.
    const t = await getTrend(db as unknown as SupabaseClient, 3, "2026-11-30");
    expect(t.months.map((m) => m.month)).toEqual([
      "2026-09-01",
      "2026-10-01",
      "2026-11-01",
    ]);
    expect(t.months.map((m) => m.revenueFils)).toEqual([100000, 200000, 300000]);
    expect(t.months.every((m) => !m.partial)).toBe(true);
    expect(t.revenueChangeBps).toBe(20000); // tripled
  });

  it("marks the month in progress and keeps it out of the headline change", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        closing("2026-09-15", 100000, 50),
        closing("2026-10-15", 200000, 80),
        closing("2026-11-02", 30000, 12),
      ],
    });

    // The 20th: November has eighteen days left to run.
    const t = await getTrend(db as unknown as SupabaseClient, 3, "2026-11-20");
    expect(t.months.map((m) => m.partial)).toEqual([false, false, true]);
    // September to October, not September to a month that is two-thirds
    // unrecorded — which would read as a 70% collapse that has not happened.
    expect(t.revenueChangeBps).toBe(10000);
    expect(t.comparedTo!.month).toBe("2026-10-01");
    // The part-month is still reported, with its own figures.
    expect(t.months[2].revenueFils).toBe(30000);
  });

  it("treats the last day of the month as the month being over", async () => {
    const db = makeFakeDb({ ...empty, daily_closings: [] });
    const t = await getTrend(db as unknown as SupabaseClient, 1, "2026-11-30");
    expect(t.months[0].partial).toBe(false);
  });

  it("steps back by calendar months, not by thirty days", async () => {
    // February is the case a 30-day step gets wrong: it would skip or repeat a
    // month depending on the direction of travel.
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        closing("2027-01-10", 10000, 5),
        closing("2027-02-10", 20000, 8),
        closing("2027-03-10", 30000, 12),
      ],
    });

    const t = await getTrend(db as unknown as SupabaseClient, 3, "2027-03-20");
    expect(t.months.map((m) => m.month)).toEqual([
      "2027-01-01",
      "2027-02-01",
      "2027-03-01",
    ]);
  });

  it("includes a month with no trading rather than dropping it", async () => {
    // A closed month is part of the trend, and a gap in the list would hide it.
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        closing("2026-09-15", 100000, 50),
        closing("2026-11-15", 300000, 120),
      ],
    });

    const t = await getTrend(db as unknown as SupabaseClient, 3, "2026-11-20");
    expect(t.months).toHaveLength(3);
    const oct = t.months[1];
    expect(oct.month).toBe("2026-10-01");
    expect(oct.revenueFils).toBe(0);
    expect(oct.tradingDays).toBe(0);
    expect(oct.breakEvenRevenueFils).toBeNull();
  });

  it("counts trading days, not calendar days", async () => {
    const db = makeFakeDb({
      ...empty,
      daily_closings: [
        closing("2026-11-01", 50000, 20),
        closing("2026-11-02", 50000, 20),
      ],
    });
    const t = await getTrend(db as unknown as SupabaseClient, 1, "2026-11-20");
    expect(t.months[0].tradingDays).toBe(2);
    expect(t.months[0].revenuePerTradingDayFils).toBe(50000);
  });

  it("will not fetch more than a year however many months are asked for", async () => {
    const db = makeFakeDb({ ...empty, daily_closings: [] });
    const t = await getTrend(db as unknown as SupabaseClient, 99, "2026-11-20");
    expect(t.months).toHaveLength(12);
  });

  it("asks for at least one month", async () => {
    const db = makeFakeDb({ ...empty, daily_closings: [] });
    const t = await getTrend(db as unknown as SupabaseClient, 0, "2026-11-20");
    expect(t.months).toHaveLength(1);
  });

  it("measures each month exactly as the Profit report does", async () => {
    // The reason this service runs a report per month instead of one grouped
    // query: a second implementation can disagree with the page it links to.
    const { getProfitReport } = await import("@/services/profit");
    const { resolvePeriod } = await import("@/lib/dates");
    const db = makeFakeDb({
      ...empty,
      daily_closings: [closing("2026-11-15", 300000, 120)],
      inventory_usage: [
        {
          id: "u1",
          occurred_on: "2026-11-15",
          source_type: "pos_import",
          source_id: "i1",
          inventory_item_id: "it1",
          qty_base: 10,
          cogs_fils: 90000,
        },
      ],
    });

    const t = await getTrend(db as unknown as SupabaseClient, 1, "2026-11-20");
    const report = await getProfitReport(
      db as unknown as SupabaseClient,
      resolvePeriod("2026-11-01", "2026-11-30"),
    );

    expect(t.months[0].revenueFils).toBe(report.summary.netSalesFils);
    expect(t.months[0].cogsFils).toBe(report.summary.cogsFils);
    expect(t.months[0].netProfitFils).toBe(report.summary.netProfitFils);
  });
});
