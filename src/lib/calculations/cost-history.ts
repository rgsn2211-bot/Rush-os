import type { InventoryCostHistory } from "@/types/inventory";

/**
 * The weighted average a stock position implies, in fils per base unit.
 *
 * Returns null at zero quantity: there is no average of nothing, and reporting
 * 0 there would read as "this item is free" in the one column the owner uses to
 * judge cost. A NEGATIVE position does have a meaningful average — value and
 * quantity are both negative, so the quotient is the rate the shortfall is
 * carried at, which is exactly what a later receipt settles against.
 */
export function avgAfterFils(
  qtyAfter: number,
  valueAfterFils: number,
): number | null {
  if (qtyAfter === 0) return null;
  return valueAfterFils / qtyAfter;
}

/** How far an average may move on one receipt before it is worth a second look. */
export const AVG_JUMP_PCT = 25;
/** How far a unit cost may sit from the item's median before the same. */
export const COST_SPREAD_MULTIPLE = 2;

export type CostFlagKind =
  | "zero_cost"
  | "unit_mismatch"
  | "off_median"
  | "avg_jump"
  | "above_highest";

export interface CostFlag {
  kind: CostFlagKind;
  /** One sentence the owner can act on, with the figures in it. */
  message: string;
}

export interface CostHistoryRow extends InventoryCostHistory {
  /** The average before this movement — the previous row's `avgAfterFils`. */
  avgBeforeFils: number | null;
  /** Cost per BASE unit this movement brought in, for purchases. */
  perBaseFils: number | null;
  flags: CostFlag[];
}

/**
 * Walk an item's cost history in order and flag the entries worth checking.
 *
 * The rules are the ones that actually found the four confirmed data-entry
 * errors in the audit, not invented heuristics:
 *
 *  - **Fairy Dish Soap**, 400x out: "400ml" from the item's name was entered as
 *    a piece count, so one bottle became 400 pieces. Caught by `unit_mismatch`
 *    — base quantity that does not equal purchase quantity x units per purchase.
 *  - **Arwa Water**, 36x: 12 bags (72 bottles) for 0.970 BHD, a dropped digit.
 *    And 490 fils/piece against a ~100 norm on another receipt.
 *  - **Condensed Milk**, 5x: 9.892 fils/ml against the owner's own 2.972
 *    estimate. Both caught by `off_median` and `avg_jump`.
 *  - **Vanila Powder, LowFat Milk, cling film**: averages ABOVE their
 *    highest-ever purchase price, which no sequence of purchases can produce.
 *    Caught by `above_highest` — these came from counts revaluing stock in
 *    place, and are the reason this ledger exists.
 *
 * A flag is a prompt to look, never a refusal: all of these are legitimate
 * occasionally (a supplier really does change price, a bulk pack really is
 * cheaper per unit).
 */
export function annotateCostHistory(
  rows: InventoryCostHistory[],
  item: { unitsPerPurchase: number; basePerStock: number },
): CostHistoryRow[] {
  const purchases = rows.filter(
    (r) => r.sourceType === "purchase" && r.qtyDelta > 0,
  );
  const perBaseOf = (r: InventoryCostHistory) =>
    r.qtyDelta > 0 ? r.valueDeltaFils / r.qtyDelta : null;

  const median = medianOf(
    purchases.map(perBaseOf).filter((v): v is number => v !== null && v > 0),
  );
  const highest = purchases.reduce<number | null>((max, r) => {
    const v = perBaseOf(r);
    if (v === null || v <= 0) return max;
    return max === null || v > max ? v : max;
  }, null);

  let previousAvg: number | null = null;

  return rows.map((row) => {
    const perBase = perBaseOf(row);
    const flags: CostFlag[] = [];

    if (row.sourceType === "purchase") {
      if (row.valueDeltaFils === 0 && row.qtyDelta > 0) {
        flags.push({
          kind: "zero_cost",
          message:
            "Received at no cost. Free stock is possible, but a forgotten " +
            "price drags this item's average towards zero.",
        });
      }

      // The conversion the item's own setup implies, against what was stored.
      const expectedBase =
        row.unitCostFils !== null && row.unitCostFils > 0
          ? (row.valueDeltaFils / row.unitCostFils) *
            item.unitsPerPurchase *
            item.basePerStock
          : null;
      if (
        expectedBase !== null &&
        expectedBase > 0 &&
        !closeEnough(expectedBase, row.qtyDelta)
      ) {
        flags.push({
          kind: "unit_mismatch",
          message:
            `Quantity does not match this item's pack size: ${fmt(row.qtyDelta)} ` +
            `base units recorded where the cost implies ${fmt(expectedBase)}. ` +
            "A pack size entered as a piece count does exactly this.",
        });
      }

      if (
        perBase !== null &&
        perBase > 0 &&
        median !== null &&
        median > 0 &&
        (perBase > median * COST_SPREAD_MULTIPLE ||
          perBase * COST_SPREAD_MULTIPLE < median)
      ) {
        flags.push({
          kind: "off_median",
          message:
            `${fmt(perBase)} fils per base unit against a usual ${fmt(median)} — ` +
            `${fmt(perBase / median)}x the normal price for this item.`,
        });
      }
    }

    if (
      row.avgAfterFils !== null &&
      previousAvg !== null &&
      previousAvg > 0 &&
      Math.abs(row.avgAfterFils - previousAvg) / previousAvg >
        AVG_JUMP_PCT / 100
    ) {
      flags.push({
        kind: "avg_jump",
        message:
          `Average moved from ${fmt(previousAvg)} to ${fmt(row.avgAfterFils)} ` +
          `fils per base unit on this one movement.`,
      });
    }

    if (
      row.avgAfterFils !== null &&
      highest !== null &&
      row.avgAfterFils > highest &&
      !closeEnough(row.avgAfterFils, highest)
    ) {
      flags.push({
        kind: "above_highest",
        message:
          `Average of ${fmt(row.avgAfterFils)} is above the highest price ever ` +
          `paid for this item (${fmt(highest)}). Purchases alone cannot produce ` +
          "that — a count revaluation can.",
      });
    }

    const annotated: CostHistoryRow = {
      ...row,
      avgBeforeFils: previousAvg,
      perBaseFils: perBase,
      flags,
    };
    // Only a known position carries forward: a pre-history row leaves the
    // "average before" of the next row unknown rather than stale.
    previousAvg = row.avgAfterFils;
    return annotated;
  });
}

function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Within a tenth of a percent — float noise, not a discrepancy. */
function closeEnough(a: number, b: number): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) / scale < 0.001;
}

/**
 * A figure inside a sentence: three decimals at most, with trailing zeros
 * trimmed, so "4.9x the normal price" does not read as "4.900x".
 *
 * Not `formatFils`: these are fils RATES per base unit (milk at 0.54 fils/ml)
 * and plain multiples, not BHD amounts — the always-three-decimals rule in
 * CLAUDE.md is about displaying money, and applying it here would turn every
 * ratio into noise.
 */
function fmt(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const rounded = Math.round(n * 1000) / 1000;
  return String(rounded);
}
