/**
 * Month against month, and how far each one is from paying for itself.
 *
 * The audit's blunt finding was that revenue fell **44%** between July
 * (1,794.313 BHD) and November (1,002.050) while fixed costs stayed near 705
 * BHD a month. Nothing in the shop's reporting showed a trend: every page
 * answers for one period at a time, so a slide that steep could run for five
 * months without appearing anywhere.
 *
 * ## Break-even is derived, not configured
 *
 * There is no "fixed costs" setting to keep up to date, and no guess about
 * which expense categories are fixed. Each month's break-even comes from its
 * own numbers:
 *
 * ```
 *   contribution        = revenue − COGS − fees
 *   costs to cover      = contribution − net profit
 *   break-even revenue  = costs to cover × revenue / contribution
 * ```
 *
 * That is the revenue at which the month's own margin would have covered
 * everything the month had to pay for. A month with no revenue, or one whose
 * margin is zero or negative, has no break-even — selling more would not get
 * there — and the figure is null rather than infinite or clamped.
 *
 * **Costs to cover is derived from net profit, not summed from expenses.**
 * The first version divided expenses alone by the margin, which left losses
 * and anything else the P&L carries outside the sum — and on real data that
 * made the column contradict the one beside it: September 2026 read as
 * 1,159.269 of revenue against 1,074.112 "needed", and a net loss of 126.437
 * on the same row, because a 171.771 bank write-off was in the profit and not
 * in the break-even. Taking `contribution − netProfit` is exact, needs no list
 * of which lines count, and keeps the two columns in agreement by
 * construction: revenue at or above break-even if and only if profit is at or
 * above zero. A later line added to the P&L is picked up with no change here.
 */

export interface MonthFigures {
  /** First day of the month, YYYY-MM-DD. */
  month: string;
  revenueFils: number;
  cogsFils: number;
  expensesFils: number;
  feesFils: number;
  lossesFils: number;
  netProfitFils: number;
  orders: number;
  /** Days in the month with an approved closing. */
  tradingDays: number;
  /**
   * The month is still running — it has not reached its last day yet.
   *
   * A part-month is not comparable with a whole one: four days of December
   * 2026 against a full month's rent reads as a 92% collapse and a 592.006
   * shortfall, neither of which is a fact about the shop. Every figure for the
   * month is still true as far as it goes; the flag is what stops it being
   * read as a month.
   */
  partial: boolean;
}

export interface TrendMonth extends MonthFigures {
  grossProfitFils: number;
  /** Basis points of revenue left after COGS and fees. */
  contributionMarginBps: number;
  /** Everything the month had to pay for out of its contribution. */
  costsToCoverFils: number;
  /** Revenue that would have covered this month's costs. Null when unreachable. */
  breakEvenRevenueFils: number | null;
  /** Revenue less break-even. Null when there is no break-even. */
  distanceToBreakEvenFils: number | null;
  avgTicketFils: number;
  revenuePerTradingDayFils: number;
  /** Change on the previous month in the list. Null for the first. */
  revenueChangeBps: number | null;
  netProfitChangeFils: number | null;
}

export interface Trend {
  months: TrendMonth[];
  /**
   * Change across the period, in basis points, measured between whole months
   * only. Null when fewer than two of them.
   */
  revenueChangeBps: number | null;
  /** The two months `revenueChangeBps` spans, so the page can name them. */
  comparedFrom: TrendMonth | null;
  comparedTo: TrendMonth | null;
  /** How many months made a profit. */
  profitableMonths: number;
  bestMonth: TrendMonth | null;
  worstMonth: TrendMonth | null;
}

const BPS = 10000;

function bpsOf(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * BPS) : 0;
}

/** Change from `was` to `now`, in basis points. Null when `was` is zero. */
function changeBps(now: number, was: number): number | null {
  if (was === 0) return null;
  return Math.round(((now - was) / Math.abs(was)) * BPS);
}

export function trendOf(figures: MonthFigures[]): Trend {
  const ordered = [...figures].sort((a, b) => a.month.localeCompare(b.month));

  const months: TrendMonth[] = ordered.map((m, i) => {
    const grossProfitFils = m.revenueFils - m.cogsFils;
    const contributionFils = m.revenueFils - m.cogsFils - m.feesFils;
    const contributionMarginBps = bpsOf(contributionFils, m.revenueFils);

    // Everything the contribution had to pay for, read back out of the profit
    // the month actually made rather than re-summed from expenses. See the
    // module note: summing left the losses and the other P&L lines out, and
    // the column disagreed with the profit beside it.
    const costsToCoverFils = contributionFils - m.netProfitFils;

    // No margin means no amount of extra revenue covers the costs, so there is
    // no break-even to report. Saying "infinity" or clamping to the month's own
    // revenue would both be lies of a different shape. A month that owed
    // nothing breaks even at zero, not below it.
    //
    // Computed from the exact contribution, NOT from `contributionMarginBps`:
    // dividing by a rate already rounded to basis points puts the answer out
    // by whatever that rounding was. On 700,000 of revenue against 300,000 of
    // contribution the exact break-even is 1,400,000 fils and the bps route
    // gives 1,399,907 — 93 fils of error invented by the display precision.
    // `contributionMarginBps` stays, for showing the margin and nothing else.
    const breakEvenRevenueFils =
      contributionFils > 0
        ? Math.max(
            0,
            Math.round((costsToCoverFils * m.revenueFils) / contributionFils),
          )
        : null;

    const prev = i > 0 ? ordered[i - 1] : null;

    return {
      ...m,
      grossProfitFils,
      contributionMarginBps,
      costsToCoverFils,
      breakEvenRevenueFils,
      distanceToBreakEvenFils:
        breakEvenRevenueFils === null
          ? null
          : m.revenueFils - breakEvenRevenueFils,
      avgTicketFils: m.orders > 0 ? Math.round(m.revenueFils / m.orders) : 0,
      revenuePerTradingDayFils:
        m.tradingDays > 0 ? Math.round(m.revenueFils / m.tradingDays) : 0,
      revenueChangeBps: prev
        ? changeBps(m.revenueFils, prev.revenueFils)
        : null,
      netProfitChangeFils: prev ? m.netProfitFils - prev.netProfitFils : null,
    };
  });

  // The headline change spans whole months only. Measuring it to a month that
  // is four days old reports a collapse that is really a calendar.
  const whole = months.filter((m) => !m.partial);
  const comparedFrom = whole.length >= 2 ? whole[0] : null;
  const comparedTo = whole.length >= 2 ? whole[whole.length - 1] : null;

  return {
    months,
    revenueChangeBps:
      comparedFrom && comparedTo
        ? changeBps(comparedTo.revenueFils, comparedFrom.revenueFils)
        : null,
    comparedFrom,
    comparedTo,
    profitableMonths: months.filter((m) => m.netProfitFils > 0).length,
    bestMonth:
      months.length === 0
        ? null
        : months.reduce((b, m) => (m.netProfitFils > b.netProfitFils ? m : b)),
    worstMonth:
      months.length === 0
        ? null
        : months.reduce((w, m) => (m.netProfitFils < w.netProfitFils ? m : w)),
  };
}
