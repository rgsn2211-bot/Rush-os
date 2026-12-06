/**
 * What each way of selling is actually worth per order.
 *
 * A 2.031 BHD cappuccino is not the same sale through four doors. Over the till
 * the shop keeps all of it; through a delivery platform it keeps what is left
 * after commission — and the audit found Talabat retaining up to **62.37%** of
 * gross on some days, with Keeta and Beanz seeded at 0% so their early sales
 * booked no commission at all. Without this comparison the owner cannot tell
 * which door is worth opening.
 *
 * ## COGS per channel is estimated, and says so
 *
 * The POS Sales By Item file gives the day's item quantities, not a split by
 * channel, so **true per-channel cost of sales is not derivable** from what the
 * shop records. Rather than leave the comparison at revenue, each channel is
 * charged the shop's own COGS rate on its sales. That is a fair estimate
 * because the menu and the recipes are the same whichever door the order comes
 * through, and it is labelled an estimate everywhere it appears. It is NOT fed
 * back into the Profit report.
 *
 * ## No fee is counted twice (requirement 7)
 *
 * Fees come from exactly the two sources `profit.ts` uses, under the same rule:
 * accrued per-order commission for delivery platforms, and recorded fee entries
 * for everything else — a recorded per-order commission on a delivery platform
 * is dropped, because the accrual already carries that money. The sum of every
 * channel's fees therefore equals the Profit report's fee total, which is
 * asserted in the tests.
 */

export type ChannelKind = "direct" | "card" | "delivery";

export interface ChannelLine {
  key: string;
  label: string;
  kind: ChannelKind;
  grossFils: number;
  orders: number;
  feesFils: number;
  /** Gross less the fees the channel costs. */
  netRevenueFils: number;
  /** Estimated — the shop's COGS rate applied to this channel's sales. */
  estimatedCogsFils: number;
  /** Net revenue less estimated cost of sales. */
  estimatedContributionFils: number;
  /** Gross per order. Zero orders gives zero, not a division by zero. */
  avgTicketFils: number;
  netPerOrderFils: number;
  /**
   * The period's contribution divided by its orders — NOT
   * `netPerOrderFils − (estimatedCogsFils / orders)`, which would accumulate
   * each column's rounding and be a fil out. The displayed table shows no
   * cost-per-order column for that reason, so nothing appears not to subtract.
   */
  contributionPerOrderFils: number;
  /** Fees as basis points of gross, so 30% reads 3000. */
  feeRateBps: number;
}

export interface ChannelProfit {
  lines: ChannelLine[];
  /** The rate used for the estimate, in basis points of revenue. */
  cogsRateBps: number;
  totals: {
    grossFils: number;
    orders: number;
    feesFils: number;
    netRevenueFils: number;
  };
}

export interface ChannelProfitInput {
  /** Cash, card and BenefitPay — NOT the aggregate delivery row. */
  directMethods: {
    key: string;
    label: string;
    salesFils: number;
    orders: number;
  }[];
  deliveryPlatforms: {
    platformId: string;
    name: string;
    salesFils: number;
    orders: number;
  }[];
  /** Accrued per-order commission, by platform name. */
  accruedByPlatform: { platform: string; feeFils: number }[];
  /**
   * Recorded fee entries that reach the P&L, already apportioned to this
   * period, with the channel and platform they were recorded against.
   */
  recordedFees: {
    channel: string;
    platform: string | null;
    feeFils: number;
  }[];
  /** Shop-wide, for the rate. */
  cogsFils: number;
  revenueFils: number;
}

const BPS = 10000;

function perOrder(fils: number, orders: number): number {
  return orders > 0 ? Math.round(fils / orders) : 0;
}

function rateBps(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * BPS) : 0;
}

export function channelProfitOf(input: ChannelProfitInput): ChannelProfit {
  const cogsRateBps = rateBps(input.cogsFils, input.revenueFils);

  const accrued = new Map<string, number>();
  for (const a of input.accruedByPlatform) {
    accrued.set(a.platform, (accrued.get(a.platform) ?? 0) + a.feeFils);
  }

  // Recorded fees land on their platform when they name one, otherwise on
  // their channel. A card processing fee names no platform; a Talabat
  // subscription does.
  const recordedByPlatform = new Map<string, number>();
  const recordedByChannel = new Map<string, number>();
  for (const f of input.recordedFees) {
    if (f.platform) {
      recordedByPlatform.set(
        f.platform,
        (recordedByPlatform.get(f.platform) ?? 0) + f.feeFils,
      );
    } else {
      recordedByChannel.set(
        f.channel,
        (recordedByChannel.get(f.channel) ?? 0) + f.feeFils,
      );
    }
  }

  const build = (
    key: string,
    label: string,
    kind: ChannelKind,
    grossFils: number,
    orders: number,
    feesFils: number,
  ): ChannelLine => {
    const netRevenueFils = grossFils - feesFils;
    const estimatedCogsFils = Math.round((grossFils * cogsRateBps) / BPS);
    const estimatedContributionFils = netRevenueFils - estimatedCogsFils;
    return {
      key,
      label,
      kind,
      grossFils,
      orders,
      feesFils,
      netRevenueFils,
      estimatedCogsFils,
      estimatedContributionFils,
      avgTicketFils: perOrder(grossFils, orders),
      netPerOrderFils: perOrder(netRevenueFils, orders),
      contributionPerOrderFils: perOrder(estimatedContributionFils, orders),
      feeRateBps: rateBps(feesFils, grossFils),
    };
  };

  const lines: ChannelLine[] = input.directMethods.map((m) =>
    build(
      m.key,
      m.label,
      m.key === "cash" ? "direct" : "card",
      m.salesFils,
      m.orders,
      recordedByChannel.get(m.key) ?? 0,
    ),
  );

  const seenPlatforms = new Set<string>();
  for (const p of input.deliveryPlatforms) {
    seenPlatforms.add(p.name);
    lines.push(
      build(
        p.platformId,
        p.name,
        "delivery",
        p.salesFils,
        p.orders,
        (accrued.get(p.name) ?? 0) + (recordedByPlatform.get(p.name) ?? 0),
      ),
    );
  }

  // A platform can be charged in a period it made no sales in — a monthly
  // subscription on a platform the shop paused, for instance. Dropping it would
  // lose the charge from this view while the Profit report still carries it,
  // and the fee totals would stop agreeing.
  const chargedButSilent = new Set<string>();
  for (const name of [...accrued.keys(), ...recordedByPlatform.keys()]) {
    if (!seenPlatforms.has(name)) chargedButSilent.add(name);
  }
  for (const name of [...chargedButSilent].sort()) {
    lines.push(
      build(
        `charged:${name}`,
        name,
        "delivery",
        0,
        0,
        (accrued.get(name) ?? 0) + (recordedByPlatform.get(name) ?? 0),
      ),
    );
  }

  // Likewise a recorded fee on a channel with no sales row of its own.
  const directKeys = new Set(input.directMethods.map((m) => m.key));
  for (const [channel, feeFils] of [...recordedByChannel.entries()].sort()) {
    if (directKeys.has(channel)) continue;
    if (channel === "delivery") continue; // platform-less delivery fee
    lines.push(build(`charged:${channel}`, channel, "card", 0, 0, feeFils));
  }
  // A delivery fee naming no platform cannot be attributed to one, so it goes
  // on its own line rather than being spread or dropped.
  const orphanDelivery = recordedByChannel.get("delivery") ?? 0;
  if (orphanDelivery !== 0) {
    lines.push(
      build("charged:delivery", "Delivery (no platform)", "delivery", 0, 0, orphanDelivery),
    );
  }

  lines.sort((a, b) => b.grossFils - a.grossFils || a.label.localeCompare(b.label));

  return {
    lines,
    cogsRateBps,
    totals: {
      grossFils: lines.reduce((s, l) => s + l.grossFils, 0),
      orders: lines.reduce((s, l) => s + l.orders, 0),
      feesFils: lines.reduce((s, l) => s + l.feesFils, 0),
      netRevenueFils: lines.reduce((s, l) => s + l.netRevenueFils, 0),
    },
  };
}

/**
 * Build the comparison straight from a Profit report.
 *
 * Everything comes from the report — the same revenue, the same fees it
 * deducted, the same COGS — so the two pages cannot drift apart and no fee is
 * decided on twice. The delivery row of `revenue.methods` is dropped because
 * the per-platform rows carry the same sales.
 */
export function channelProfitFromReport(report: {
  revenue: {
    netSalesFils: number;
    methods: { key: string; label: string; salesFils: number; orders: number }[];
    deliveryPlatforms: {
      platformId: string;
      name: string;
      salesFils: number;
      orders: number;
    }[];
  };
  cogs: { totalFils: number };
  fees: {
    accruedByPlatform: { platform: string; feeFils: number }[];
    recordedFeeShares: {
      channel: string;
      platform: string | null;
      feeFils: number;
    }[];
  };
}): ChannelProfit {
  return channelProfitOf({
    directMethods: report.revenue.methods.filter((m) => m.key !== "delivery"),
    deliveryPlatforms: report.revenue.deliveryPlatforms,
    accruedByPlatform: report.fees.accruedByPlatform,
    recordedFees: report.fees.recordedFeeShares,
    cogsFils: report.cogs.totalFils,
    revenueFils: report.revenue.netSalesFils,
  });
}
