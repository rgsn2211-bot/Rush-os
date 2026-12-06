import { describe, it, expect } from "vitest";
import { trendOf, type MonthFigures } from "./trend";

/**
 * A month that adds up.
 *
 * `netProfitFils` follows the other figures unless a case states it outright,
 * because break-even is now derived from the profit rather than re-summed
 * from expenses. A fixture whose profit disagreed with its own revenue and
 * costs would be testing a month that cannot exist.
 */
const month = (m: string, over: Partial<MonthFigures> = {}): MonthFigures => {
  const base = {
    month: m,
    revenueFils: 1000000,
    cogsFils: 300000,
    expensesFils: 600000,
    feesFils: 100000,
    lossesFils: 0,
    orders: 500,
    tradingDays: 30,
    partial: false,
    ...over,
  };
  return {
    ...base,
    netProfitFils:
      over.netProfitFils ??
      base.revenueFils -
        base.cogsFils -
        base.feesFils -
        base.expensesFils -
        base.lossesFils,
  };
};

describe("trendOf", () => {
  it("measures the slide the audit found: July to November", () => {
    // 1,794.313 → 1,002.050 BHD over five months.
    const t = trendOf([
      month("2026-07-01", { revenueFils: 1794313 }),
      month("2026-08-01", { revenueFils: 1500000 }),
      month("2026-09-01", { revenueFils: 1300000 }),
      month("2026-10-01", { revenueFils: 1100000 }),
      month("2026-11-01", { revenueFils: 1002050 }),
    ]);
    // −44.15%: (1,002,050 − 1,794,313) / 1,794,313.
    expect(t.revenueChangeBps).toBe(-4415);
    expect(t.months[0].revenueChangeBps).toBeNull();
    expect(t.months[4].revenueChangeBps).toBe(-890); // −8.9% on October
  });

  it("derives break-even from the month's own margin, with no fixed-cost setting", () => {
    // Revenue 1,000.000, COGS 300.000, fees 100.000 → 60% contribution.
    // Expenses 600.000 ÷ 0.60 = 1,000.000 of revenue to break even. The month
    // is exactly at it.
    const t = trendOf([month("2026-11-01")]);
    const m = t.months[0];
    expect(m.contributionMarginBps).toBe(6000);
    expect(m.breakEvenRevenueFils).toBe(1000000);
    expect(m.distanceToBreakEvenFils).toBe(0);
  });

  it("says how far short a month fell", () => {
    const t = trendOf([month("2026-11-01", { revenueFils: 700000 })]);
    const m = t.months[0];
    // 700,000 − 300,000 − 100,000 = 300,000 contribution → 42.857%, shown as
    // 4286 bps. Break-even is 600,000 × 700,000 / 300,000 = 1,400,000 EXACTLY,
    // computed from the fils and not from the rounded rate, which would give
    // 1,399,907 — see the note in trend.ts.
    expect(m.contributionMarginBps).toBe(4286);
    expect(m.breakEvenRevenueFils).toBe(1400000);
    expect(m.distanceToBreakEvenFils).toBe(-700000);
  });

  it("reports no break-even when the margin is gone, rather than infinity", () => {
    // COGS and fees exceed revenue: selling more digs the hole deeper, so
    // there is no revenue figure that covers the costs.
    const t = trendOf([
      month("2026-11-01", {
        revenueFils: 100000,
        cogsFils: 90000,
        feesFils: 30000,
      }),
    ]);
    const m = t.months[0];
    expect(m.contributionMarginBps).toBeLessThan(0);
    expect(m.breakEvenRevenueFils).toBeNull();
    expect(m.distanceToBreakEvenFils).toBeNull();
  });

  it("reports no break-even for a month with no revenue", () => {
    const t = trendOf([
      month("2026-11-01", { revenueFils: 0, cogsFils: 0, orders: 0 }),
    ]);
    expect(t.months[0].breakEvenRevenueFils).toBeNull();
    expect(t.months[0].avgTicketFils).toBe(0);
  });

  it("sorts by month however the caller supplies them", () => {
    const t = trendOf([
      month("2026-11-01", { revenueFils: 3 }),
      month("2026-09-01", { revenueFils: 1 }),
      month("2026-10-01", { revenueFils: 2 }),
    ]);
    expect(t.months.map((m) => m.month)).toEqual([
      "2026-09-01",
      "2026-10-01",
      "2026-11-01",
    ]);
    // ...and the change is against the month before it, not the input order.
    expect(t.months[1].revenueChangeBps).toBe(10000); // 1 → 2 is +100%
  });

  it("leaves the change null rather than dividing by a zero month", () => {
    const t = trendOf([
      month("2026-10-01", { revenueFils: 0 }),
      month("2026-11-01", { revenueFils: 50000 }),
    ]);
    expect(t.months[1].revenueChangeBps).toBeNull();
    expect(t.revenueChangeBps).toBeNull();
  });

  it("measures a change out of a loss by its size, not its sign", () => {
    // −100.000 to −50.000 is an improvement of half, not a fall of half.
    const t = trendOf([
      month("2026-10-01", { netProfitFils: -100000, revenueFils: 100000 }),
      month("2026-11-01", { netProfitFils: -50000, revenueFils: 50000 }),
    ]);
    expect(t.months[1].netProfitChangeFils).toBe(50000);
  });

  it("counts profitable months and names the best and worst", () => {
    const t = trendOf([
      month("2026-09-01", { netProfitFils: 50000 }),
      month("2026-10-01", { netProfitFils: -200000 }),
      month("2026-11-01", { netProfitFils: 10000 }),
    ]);
    expect(t.profitableMonths).toBe(2);
    expect(t.bestMonth!.month).toBe("2026-09-01");
    expect(t.worstMonth!.month).toBe("2026-10-01");
  });

  it("divides revenue by trading days, not calendar days", () => {
    // A month the shop opened on the 20th should not read as a weak month.
    const t = trendOf([
      month("2026-11-01", { revenueFils: 300000, tradingDays: 10 }),
    ]);
    expect(t.months[0].revenuePerTradingDayFils).toBe(30000);
  });

  it("handles a single month and an empty list", () => {
    expect(trendOf([month("2026-11-01")]).revenueChangeBps).toBeNull();
    const none = trendOf([]);
    expect(none.months).toEqual([]);
    expect(none.bestMonth).toBeNull();
    expect(none.profitableMonths).toBe(0);
  });
});

describe("break-even precision", () => {
  it("is exact on figures whose margin does not land on a basis point", () => {
    // The guard on the fix: deriving break-even from contributionMarginBps
    // instead of the fils puts this out by 93 fils.
    const t = trendOf([
      {
        month: "2026-11-01",
        revenueFils: 700000,
        cogsFils: 300000,
        feesFils: 100000,
        expensesFils: 600000,
        lossesFils: 0,
        netProfitFils: -300000,
        orders: 300,
        tradingDays: 30,
        partial: false,
      },
    ]);
    const m = t.months[0];
    expect(m.breakEvenRevenueFils).toBe(1400000);
    // At break-even revenue the month's own margin exactly covers expenses.
    const marginAtBreakEven =
      (m.breakEvenRevenueFils! * (m.revenueFils - m.cogsFils - m.feesFils)) /
      m.revenueFils;
    expect(Math.round(marginAtBreakEven)).toBe(m.expensesFils);
  });
});

describe("break-even agrees with the profit beside it", () => {
  it("covers everything the month paid for, not expenses alone", () => {
    // September 2026, real figures. A 171.771 BHD bank write-off and 9.727 of
    // shrinkage sit in the net profit but in no expense line. Dividing
    // expenses alone by the margin put break-even at 1,074.112 — BELOW the
    // month's 1,159.269 of revenue — on a row whose own profit column read
    // −126.437. The table contradicted itself.
    const t = trendOf([
      month("2026-09-01", {
        revenueFils: 1159269,
        cogsFils: 361104,
        feesFils: 48604,
        expensesFils: 694500,
        lossesFils: 9727,
        netProfitFils: -126437,
        orders: 607,
        tradingDays: 30,
      }),
    ]);
    const m = t.months[0];
    expect(m.costsToCoverFils).toBe(875998);
    expect(m.breakEvenRevenueFils).toBe(1354816);
    // The point of the fix: short of break-even, and losing money, agree.
    expect(m.distanceToBreakEvenFils).toBe(-195547);
    expect(m.netProfitFils).toBeLessThan(0);
  });

  it("puts the two columns on the same side of zero, month after month", () => {
    const months = [
      month("2026-07-01", {
        revenueFils: 1794313,
        cogsFils: 581363,
        feesFils: 100523,
        expensesFils: 930976,
        lossesFils: -28277,
        netProfitFils: 209728,
      }),
      month("2026-09-01", {
        revenueFils: 1159269,
        cogsFils: 361104,
        feesFils: 48604,
        expensesFils: 694500,
        lossesFils: 9727,
        netProfitFils: -126437,
      }),
      month("2026-10-01", {
        revenueFils: 1009230,
        cogsFils: 314663,
        feesFils: 46186,
        expensesFils: 740240,
        lossesFils: -16440,
        netProfitFils: -75419,
      }),
      month("2026-11-01", {
        revenueFils: 1002050,
        cogsFils: 328504,
        feesFils: 94563,
        expensesFils: 600000,
        lossesFils: 128492,
        netProfitFils: -149509,
      }),
    ];
    for (const m of trendOf(months).months) {
      expect(m.distanceToBreakEvenFils).not.toBeNull();
      expect(m.distanceToBreakEvenFils! >= 0).toBe(m.netProfitFils >= 0);
    }
  });

  it("breaks even at zero when the month owed nothing", () => {
    // Contribution 600,000 and profit 600,000: nothing left to cover, so any
    // revenue at all is above water. Not a negative break-even.
    const t = trendOf([month("2026-11-01", { netProfitFils: 600000 })]);
    expect(t.months[0].costsToCoverFils).toBe(0);
    expect(t.months[0].breakEvenRevenueFils).toBe(0);
  });
});

describe("a month still running", () => {
  const partialDecember = month("2026-12-01", {
    revenueFils: 140970,
    cogsFils: 34143,
    feesFils: 16434,
    expensesFils: 470000,
    lossesFils: -8786,
    netProfitFils: -370821,
    orders: 64,
    tradingDays: 4,
    partial: true,
  });

  it("is left out of the headline change, which names the months it spans", () => {
    const t = trendOf([
      month("2026-07-01", { revenueFils: 1794313 }),
      month("2026-11-01", { revenueFils: 1002050 }),
      partialDecember,
    ]);
    // −44.2% July to November, the audit's finding — not the −92.1% that
    // measuring four days of December against a whole July reports.
    expect(t.revenueChangeBps).toBe(-4415);
    expect(t.comparedFrom!.month).toBe("2026-07-01");
    expect(t.comparedTo!.month).toBe("2026-11-01");
    // The month itself is still in the list, with its own figures.
    expect(t.months).toHaveLength(3);
    expect(t.months[2].partial).toBe(true);
  });

  it("leaves the change unreported when only one whole month is in range", () => {
    const t = trendOf([month("2026-11-01"), partialDecember]);
    expect(t.revenueChangeBps).toBeNull();
    expect(t.comparedFrom).toBeNull();
    expect(t.comparedTo).toBeNull();
  });

  it("still reports per-trading-day revenue, which is comparable", () => {
    const t = trendOf([
      month("2026-11-01", { revenueFils: 1002050, tradingDays: 30 }),
      partialDecember,
    ]);
    // 33.402 a day against 35.243: December is not down at all per day, which
    // the raw −85.9% on the month hides completely.
    expect(t.months[0].revenuePerTradingDayFils).toBe(33402);
    expect(t.months[1].revenuePerTradingDayFils).toBe(35243);
  });
});
