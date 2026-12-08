/**
 * Catching a quantity typed in the wrong unit, without telling the worker what
 * we expected.
 *
 * Counting is deliberately blind: the worker never sees the on-hand figure, so
 * a count is evidence rather than a confirmation. That rules out the obvious
 * guard — "we expected 3, you typed 2850" — because it hands over the answer.
 *
 * What can be said safely is a RATIO. "That is about 950× what we expect" tells
 * the worker their number is the wrong size without telling them the right one:
 * from a multiple alone the expected figure cannot be recovered, since the
 * multiple is rounded and the worker's own number is the only other term.
 *
 * The error this exists for is a stock/base unit mix-up — typing 2850 into a
 * box that counts bottles, where 1 btl = 2850 ml. That is the single biggest
 * source of the "large unexplained jumps" in the audit.
 */

/** How many times the expected amount counts as implausible. */
export const COUNT_WARN_MULTIPLE = 10;

export interface CountSanityWarning {
  /** Rounded, and only ever >= COUNT_WARN_MULTIPLE. Null when not computable. */
  factor: number | null;
  /** The stock-unit amount that was typed, for echoing back. */
  countedStockQty: number;
  /** What the typed number would mean in base units. */
  impliedBaseQty: number;
}

export interface CountSanityInput {
  /** As typed, in the item's stock unit. */
  countedStockQty: number;
  /** The item's on-hand in base units. */
  expectedBaseQty: number;
  basePerStock: number;
}

/**
 * Whether a counted quantity is implausible enough to ask about.
 *
 * Never blocks and never reveals the expected amount — the caller shows a
 * question the worker can dismiss. Returns null when the number looks ordinary.
 *
 * Two cases, because the useful signal differs:
 *
 *  1. There is stock on the books. Then the ratio is meaningful, and a count
 *     ten times the expected amount is worth a second look.
 *  2. The books say zero or less (common in this shop — stock is allowed to go
 *     negative). There is no ratio to take, so the only signal left is the
 *     shape of the number: a stock-unit figure at or above the pack size is
 *     almost always base units typed into a stock-unit box. Restricted to items
 *     where the two units actually differ, so cups and bags never trip it.
 */
export function countSanityWarning(
  input: CountSanityInput,
): CountSanityWarning | null {
  const { countedStockQty, expectedBaseQty, basePerStock } = input;
  if (!Number.isFinite(countedStockQty) || countedStockQty <= 0) return null;

  const perStock = basePerStock || 1;
  const countedBaseQty = countedStockQty * perStock;
  const base = {
    countedStockQty,
    impliedBaseQty: Math.round(countedBaseQty * 1000) / 1000,
  };

  if (expectedBaseQty > 0) {
    const factor = countedBaseQty / expectedBaseQty;
    if (factor < COUNT_WARN_MULTIPLE) return null;
    return { ...base, factor: Math.round(factor) };
  }

  // Nothing on the books to compare against.
  if (perStock > 1 && countedStockQty >= perStock) {
    return { ...base, factor: null };
  }
  return null;
}
