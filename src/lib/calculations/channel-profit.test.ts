import { describe, it, expect } from "vitest";
import { channelProfitOf, type ChannelProfitInput } from "./channel-profit";

const base: ChannelProfitInput = {
  directMethods: [
    { key: "cash", label: "Cash", salesFils: 0, orders: 0 },
    { key: "card", label: "Card", salesFils: 0, orders: 0 },
    { key: "benefitpay", label: "BenefitPay", salesFils: 0, orders: 0 },
  ],
  deliveryPlatforms: [],
  accruedByPlatform: [],
  recordedFees: [],
  cogsFils: 0,
  revenueFils: 0,
};

const line = (r: ReturnType<typeof channelProfitOf>, label: string) =>
  r.lines.find((l) => l.label === label)!;

describe("channelProfitOf", () => {
  it("shows what an order is worth through each door", () => {
    // Same 2.031 BHD ticket four ways. Talabat takes 30%, the card rail 2%.
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 203100, orders: 100 },
        { key: "card", label: "Card", salesFils: 203100, orders: 100 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 0, orders: 0 },
      ],
      deliveryPlatforms: [
        { platformId: "p1", name: "Talabat", salesFils: 203100, orders: 100 },
      ],
      accruedByPlatform: [{ platform: "Talabat", feeFils: 60930 }],
      recordedFees: [{ channel: "card", platform: null, feeFils: 4062 }],
      cogsFils: 182790, // 30% of 609,300
      revenueFils: 609300,
    });

    expect(r.cogsRateBps).toBe(3000);

    const cash = line(r, "Cash");
    expect(cash.feesFils).toBe(0);
    expect(cash.avgTicketFils).toBe(2031);
    expect(cash.netPerOrderFils).toBe(2031);
    expect(cash.contributionPerOrderFils).toBe(2031 - 609); // ticket − est. cost

    const talabat = line(r, "Talabat");
    expect(talabat.feeRateBps).toBe(3000);
    expect(talabat.netPerOrderFils).toBe(1422);
    // The number the decision turns on: 0.812 on a delivery order against
    // 1.422 over the till.
    //
    // 812, not 813. Contribution per order is the period's contribution
    // divided by its orders (81,240 / 100 = 812.4), not the difference of two
    // already-rounded per-order figures (1422 − 609 = 813). The first is the
    // true rate; the second accumulates each column's rounding. The UI
    // therefore shows no cost-per-order column, so nothing on screen appears
    // to subtract incorrectly.
    expect(talabat.contributionPerOrderFils).toBe(812);
    expect(cash.contributionPerOrderFils).toBeGreaterThan(
      talabat.contributionPerOrderFils,
    );
  });

  it("never counts a fee twice — the total matches the Profit report's", () => {
    // Requirement 7, stated as the identity it is: per-channel fees must sum to
    // what the P&L deducted. The caller passes the SAME accruals and the SAME
    // already-filtered recorded fees that profit.ts uses.
    const accrued = [
      { platform: "Talabat", feeFils: 60930 },
      { platform: "Keeta", feeFils: 12000 },
    ];
    const recorded = [
      { channel: "delivery", platform: "Talabat", feeFils: 25000 },
      { channel: "card", platform: null, feeFils: 4062 },
    ];
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 100000, orders: 50 },
        { key: "card", label: "Card", salesFils: 200000, orders: 80 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 0, orders: 0 },
      ],
      deliveryPlatforms: [
        { platformId: "p1", name: "Talabat", salesFils: 203100, orders: 100 },
        { platformId: "p2", name: "Keeta", salesFils: 40000, orders: 20 },
      ],
      accruedByPlatform: accrued,
      recordedFees: recorded,
      cogsFils: 100000,
      revenueFils: 543100,
    });

    const profitReportFees =
      accrued.reduce((s, a) => s + a.feeFils, 0) +
      recorded.reduce((s, f) => s + f.feeFils, 0);
    expect(r.totals.feesFils).toBe(profitReportFees);
  });

  it("gross across the channels equals the period's revenue", () => {
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 39500, orders: 15 },
        { key: "card", label: "Card", salesFils: 500000, orders: 200 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 60000, orders: 25 },
      ],
      deliveryPlatforms: [
        { platformId: "p1", name: "Talabat", salesFils: 402550, orders: 150 },
      ],
      cogsFils: 328504,
      revenueFils: 1002050,
    });
    expect(r.totals.grossFils).toBe(1002050);
  });

  it("keeps a platform charged in a period it made no sales in", () => {
    // A monthly subscription on a paused platform. Dropping the row would lose
    // the charge here while the Profit report still carries it.
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 100000, orders: 50 },
        { key: "card", label: "Card", salesFils: 0, orders: 0 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 0, orders: 0 },
      ],
      recordedFees: [{ channel: "delivery", platform: "Jahez", feeFils: 25000 }],
      cogsFils: 30000,
      revenueFils: 100000,
    });
    const jahez = line(r, "Jahez");
    expect(jahez.grossFils).toBe(0);
    expect(jahez.feesFils).toBe(25000);
    expect(jahez.netRevenueFils).toBe(-25000);
    expect(r.totals.feesFils).toBe(25000);
  });

  it("gives a delivery fee naming no platform its own line", () => {
    const r = channelProfitOf({
      ...base,
      recordedFees: [{ channel: "delivery", platform: null, feeFils: 7000 }],
    });
    expect(line(r, "Delivery (no platform)").feesFils).toBe(7000);
    expect(r.totals.feesFils).toBe(7000);
  });

  it("does not divide by zero on a channel with no orders", () => {
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 0, orders: 0 },
        { key: "card", label: "Card", salesFils: 0, orders: 0 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 0, orders: 0 },
      ],
    });
    for (const l of r.lines) {
      expect(l.avgTicketFils).toBe(0);
      expect(l.netPerOrderFils).toBe(0);
      expect(l.feeRateBps).toBe(0);
    }
  });

  it("reports a fee rate above anything normal rather than capping it", () => {
    // The audit found Talabat retaining 62.37% on some days. A report that
    // quietly clamped that would hide the finding.
    const r = channelProfitOf({
      ...base,
      deliveryPlatforms: [
        { platformId: "p1", name: "Talabat", salesFils: 100000, orders: 40 },
      ],
      accruedByPlatform: [{ platform: "Talabat", feeFils: 62370 }],
      cogsFils: 30000,
      revenueFils: 100000,
    });
    const t = line(r, "Talabat");
    expect(t.feeRateBps).toBe(6237);
    // 100,000 gross, 62,370 kept by the platform, 30,000 of estimated cost:
    // 7,630 left, against the 70,000 the same sales would leave over the till.
    expect(t.estimatedContributionFils).toBe(7630);
    expect(t.estimatedContributionFils).toBeLessThan(70000 / 8);
  });

  it("ranks the busiest channel first", () => {
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 10000, orders: 5 },
        { key: "card", label: "Card", salesFils: 90000, orders: 40 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 50000, orders: 20 },
      ],
      cogsFils: 0,
      revenueFils: 150000,
    });
    expect(r.lines.map((l) => l.label)).toEqual([
      "Card",
      "BenefitPay",
      "Cash",
    ]);
  });

  it("charges no estimated cost when the shop has no COGS rate", () => {
    const r = channelProfitOf({
      ...base,
      directMethods: [
        { key: "cash", label: "Cash", salesFils: 100000, orders: 50 },
        { key: "card", label: "Card", salesFils: 0, orders: 0 },
        { key: "benefitpay", label: "BenefitPay", salesFils: 0, orders: 0 },
      ],
      cogsFils: 0,
      revenueFils: 0,
    });
    expect(r.cogsRateBps).toBe(0);
    expect(line(r, "Cash").estimatedCogsFils).toBe(0);
  });
});
