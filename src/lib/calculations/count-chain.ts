/**
 * What re-running the historical counts in date order would book.
 *
 * Six approved counts have to be corrected, and they cannot be corrected
 * independently: each count's variance is measured against the position the
 * books held on its date, and an earlier count's correction is part of that
 * position. So re-running Jul 31 changes the input to Sep 3, and so on.
 *
 * Simulating that by replaying the services over a copy of production would be
 * one way to preview it. It is not needed, because the chain collapses.
 *
 * Write, for one item:
 *
 *   S_j  the non-count movements dated on or before count j — purchases (at
 *        their true receipt date), POS deductions, waste, the opening balance.
 *        These never change: a correction to a count does not move them.
 *   V_j  the running total of count variances after count j.
 *   c_j  what the worker counted.
 *
 * Under the corrected rule the expected position at count j is S_j + V_(j−1),
 * so
 *
 *   v_j = c_j − S_j − V_(j−1)
 *   V_j = V_(j−1) + v_j = c_j − S_j
 *
 * The running total telescopes: every count's cumulative effect depends only on
 * its OWN counted figure and the movements up to its own date. Therefore
 *
 *   v_j = (c_j − S_j) − (c_(j−1) − S_(j−1))
 *
 * and the stock left at the end is c_k plus whatever moved after the last
 * count — which is the physical fact you would want: the last count stands,
 * adjusted for what has happened since.
 *
 * This file is the closed form. `count-chain.test.ts` proves it agrees with the
 * services themselves, by running counts through `reviewCount` and comparing;
 * that is what makes it safe to use for a preview over production figures
 * instead of replaying 15,000 rows of ledger.
 */

/** One count's line for one item, in date order. */
export interface ChainStep {
  countId: string;
  /** The count's business date. */
  effectiveOn: string;
  /** What the worker counted, in base units. */
  countedBaseQty: number;
  /** Non-count movements for this item dated on or before `effectiveOn`. */
  nonCountBaseQtyToDate: number;
}

export interface ChainResult extends ChainStep {
  /** The expected position the corrected rule measures against. */
  expectedBaseQty: number;
  /** counted − expected. Negative is a shortage. */
  varianceBaseQty: number;
  /** The running total of variances through this step. */
  cumulativeVarianceBaseQty: number;
}

/**
 * Walk one item's counts in date order and give each its corrected variance.
 *
 * `steps` must already be sorted by business date (then by the order the counts
 * were applied, for two counts sharing a date).
 */
export function chainCounts(steps: readonly ChainStep[]): ChainResult[] {
  let cumulative = 0;
  const out: ChainResult[] = [];
  for (const step of steps) {
    const expectedBaseQty = step.nonCountBaseQtyToDate + cumulative;
    const varianceBaseQty = step.countedBaseQty - expectedBaseQty;
    cumulative += varianceBaseQty;
    out.push({
      ...step,
      expectedBaseQty,
      varianceBaseQty,
      cumulativeVarianceBaseQty: cumulative,
    });
  }
  return out;
}
