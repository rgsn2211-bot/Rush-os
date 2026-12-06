import type { SupabaseClient } from "@supabase/supabase-js";
import {
  monthBoundsOf,
  todayInBahrain,
  addDays,
  type Period,
} from "@/lib/dates";
import {
  trendOf,
  type MonthFigures,
  type Trend,
} from "@/lib/calculations/trend";
import { getProfitReport } from "@/services/profit";

/** Months shown by default, and the most the page will ask for. */
export const DEFAULT_TREND_MONTHS = 6;
export const MAX_TREND_MONTHS = 12;

/**
 * The last N months, each measured exactly as the Profit report measures a
 * period.
 *
 * Deliberately `getProfitReport` per month rather than one wide query grouped
 * by month. The report is not a sum of columns — it reads the usage ledger for
 * COGS, apportions recorded fees across the days they cover, nets restatements
 * and keeps complimentary cost inside COGS — and a second implementation of
 * all that, written to run in one pass, is a second implementation that can
 * disagree. A trend whose months do not match the page they link to is worse
 * than no trend.
 *
 * The cost is N times the heaviest read set in the application, run in
 * parallel. For a shop five months old with 9,651 usage rows that is fine; the
 * cap exists so it stays fine.
 */
export async function getTrend(
  db: SupabaseClient,
  months: number = DEFAULT_TREND_MONTHS,
  endingOn: string = todayInBahrain(),
): Promise<Trend> {
  const count = Math.max(1, Math.min(MAX_TREND_MONTHS, Math.floor(months)));

  // Walk back a month at a time from the month `endingOn` falls in. Stepping
  // to the day before each month's first day lands in the previous month
  // whatever its length, which subtracting 30 days does not.
  const periods: Period[] = [];
  let cursor = endingOn;
  for (let i = 0; i < count; i++) {
    const bounds = monthBoundsOf(cursor);
    periods.unshift(bounds);
    cursor = addDays(bounds.fromInclusive, -1);
  }

  const reports = await Promise.all(periods.map((p) => getProfitReport(db, p)));

  const figures: MonthFigures[] = reports.map((r, i) => ({
    month: periods[i].fromInclusive,
    revenueFils: r.summary.netSalesFils,
    cogsFils: r.summary.cogsFils,
    expensesFils: r.summary.expensesFils,
    feesFils: r.summary.feesFils,
    lossesFils: r.summary.lossesFils,
    netProfitFils: r.summary.netProfitFils,
    orders: r.revenue.totalOrders,
    tradingDays: r.revenue.closingsCount,
    // The month in progress: its last day has not happened yet. Its figures
    // are true to date and not comparable with a whole month, and the page
    // says so rather than letting four days read as a quarter's collapse.
    partial: periods[i].toInclusive > endingOn,
  }));

  return trendOf(figures);
}
