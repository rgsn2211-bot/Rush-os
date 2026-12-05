import type { DeliveryPlatformRate } from "@/types/delivery";

/**
 * Which commission rate applied on a given day.
 *
 * One rule: the latest rate starting on or before the date. The same rule lives
 * in `platform_rate_on` in the database, because the accrual path and the
 * recompute path must answer this question identically — and a rate rule
 * written twice is a rate rule with two answers, which is how Beanz came to be
 * configured at 12.5% while 421,929 fils of its gross accrued at 10.00%.
 *
 * Returns null when the date precedes every recorded rate. NOT a zero rate: a
 * caller that treated "unknown" as 0% would book no commission at all, which is
 * exactly what happened to Keeta and Beanz when they were seeded at 0%.
 */
export function rateOn(
  rates: DeliveryPlatformRate[],
  date: string,
): DeliveryPlatformRate | null {
  let best: DeliveryPlatformRate | null = null;
  for (const r of rates) {
    if (r.effectiveFrom > date) continue;
    if (!best || r.effectiveFrom > best.effectiveFrom) best = r;
  }
  return best;
}

/**
 * Platform's cut on a day's sales: commission on gross, plus a fixed fee per
 * order. Integer fils throughout.
 */
export function commissionFils(
  salesFils: number,
  orders: number,
  commissionBps: number,
  fixedFeeFils: number,
): number {
  return (
    Math.round((salesFils * commissionBps) / 10000) + orders * fixedFeeFils
  );
}

/** Commission as a percentage, for display. 1250 bps → 12.5. */
export function bpsToPct(bps: number): number {
  return bps / 100;
}
