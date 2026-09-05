/**
 * Per-item cost for any period — what each inventory item actually cost the
 * shop between two dates.
 *
 * The Profit report already breaks COGS down by item, but only the part that
 * came from POS sales. This answers the wider question: for this item, over
 * this month, how much value left the shelf, and how did it split between
 * being sold, used internally, wasted or found missing at a count?
 *
 * Reads the same usage ledger every other report reads, so it can never
 * disagree with Profit or Losses about the same period.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { listUsageBetween } from "@/repositories/inventory-usage";
import { listInventoryItems } from "@/repositories/inventory-items";
import { listCogsAdjustmentsBetween } from "@/repositories/cogs-adjustments";
import {
  emptyBuckets,
  bucketFor,
  usageMix,
  isHighWaste,
  type UsageBuckets,
  type UsageMix,
} from "@/lib/calculations/usage-mix";
import type { Period } from "@/lib/dates";

export interface ItemCostLine {
  inventoryItemId: string;
  name: string;
  baseUnit: string;
  stockUnit: string;
  basePerStock: number;
  /** Net quantity consumed in the period, in base units. */
  qtyBase: number;
  /**
   * Cost of everything that left the shelf: sold + used + wasted + shrinkage,
   * less any overage found. This is the item's total cost for the period.
   */
  cogsFils: number;
  /** The POS-sales portion — what Profit's COGS-by-item counts. */
  soldFils: number;
  /** Value split by how the stock left. */
  mix: UsageMix;
  /** Average cost per base unit over the period, or 0 with no consumption. */
  avgUnitCostFils: number;
  /** Share of the period's total item cost, as a percentage. */
  sharePct: number;
  /** Waste above the alert threshold, with enough volume to mean something. */
  highWaste: boolean;
  /** Manual COGS adjustments attributed to this item in the period. */
  adjustmentsFils: number;
}

export interface ItemCostReport {
  fromInclusive: string;
  toInclusive: string;
  lines: ItemCostLine[];
  /** Total cost across every item — the denominator behind `sharePct`. */
  totalFils: number;
  /** Adjustments not attributed to any single item. */
  unattributedAdjustmentsFils: number;
}

export async function getItemCostReport(
  db: SupabaseClient,
  period: Period,
): Promise<ItemCostReport> {
  const { fromInclusive, toExclusive, toInclusive } = period;

  const [usage, items, adjustments] = await Promise.all([
    listUsageBetween(db, fromInclusive, toExclusive),
    listInventoryItems(db),
    listCogsAdjustmentsBetween(db, fromInclusive, toExclusive),
  ]);

  const itemById = new Map(items.map((i) => [i.id, i]));

  const adjustmentByItem = new Map<string, number>();
  let unattributedAdjustmentsFils = 0;
  for (const a of adjustments) {
    if (!a.inventoryItemId) {
      unattributedAdjustmentsFils += a.amountFils;
      continue;
    }
    adjustmentByItem.set(
      a.inventoryItemId,
      (adjustmentByItem.get(a.inventoryItemId) ?? 0) + a.amountFils,
    );
  }

  const acc = new Map<
    string,
    { qtyBase: number; cogsFils: number; buckets: UsageBuckets }
  >();

  for (const u of usage) {
    const entry = acc.get(u.inventoryItemId) ?? {
      qtyBase: 0,
      cogsFils: 0,
      buckets: emptyBuckets(),
    };
    entry.qtyBase += u.qtyBase;
    entry.cogsFils += u.cogsFils;
    // Keyed on usageClass, not sourceType: this report is about HOW the stock
    // left, which is exactly what a reclassification corrects. Profit stays
    // keyed on sourceType so net profit is unaffected by reclassifying.
    entry.buckets[bucketFor(u.usageClass)] += u.cogsFils;
    acc.set(u.inventoryItemId, entry);
  }

  // An item with no consumption but an adjustment against it still belongs.
  for (const itemId of adjustmentByItem.keys()) {
    if (!acc.has(itemId)) {
      acc.set(itemId, { qtyBase: 0, cogsFils: 0, buckets: emptyBuckets() });
    }
  }

  const lines: ItemCostLine[] = [...acc.entries()].map(([id, entry]) => {
    const item = itemById.get(id);
    const mix = usageMix(entry.buckets);
    const adjustmentsFils = adjustmentByItem.get(id) ?? 0;
    const cogsFils = entry.cogsFils + adjustmentsFils;

    return {
      inventoryItemId: id,
      name: item?.name ?? "Deleted item",
      baseUnit: item?.baseUnit ?? "",
      stockUnit: item?.stockUnit ?? item?.baseUnit ?? "",
      basePerStock: item?.basePerStock ?? 1,
      qtyBase: entry.qtyBase,
      cogsFils,
      soldFils: entry.buckets.sold,
      mix,
      avgUnitCostFils: entry.qtyBase > 0 ? entry.cogsFils / entry.qtyBase : 0,
      sharePct: 0, // filled in below, once the total is known
      highWaste: isHighWaste(mix),
      adjustmentsFils,
    };
  });

  // Only positive cost contributes to the share denominator — an item that net
  // GAINED value in the period should not shrink everyone else's percentage.
  const totalFils = lines.reduce((s, l) => s + Math.max(0, l.cogsFils), 0);
  for (const line of lines) {
    line.sharePct =
      totalFils > 0 ? (Math.max(0, line.cogsFils) / totalFils) * 100 : 0;
  }

  lines.sort((a, b) => b.cogsFils - a.cogsFils);

  return {
    fromInclusive,
    toInclusive,
    lines,
    totalFils,
    unattributedAdjustmentsFils,
  };
}
