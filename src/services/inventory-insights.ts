import type { SupabaseClient } from "@supabase/supabase-js";
import type { InventoryItem, Supplier } from "@/types/inventory";
import {
  computeItemInsight,
  type ItemInsight,
} from "@/lib/calculations/consumption";
import { addDays, todayInBahrain } from "@/lib/dates";
import { listUsageBetween } from "@/repositories/inventory-usage";
import { listInventoryItems } from "@/repositories/inventory-items";
import { listSuppliers } from "@/repositories/suppliers";
import { listRecipeItemCounts } from "@/repositories/products";
import {
  inventoryDataQualityOf,
  type InventoryDataQuality,
} from "@/lib/calculations/data-quality";
import {
  stockCoverOf,
  tiedUpStockOf,
  type TiedUpLine,
  type TiedUpStock,
} from "@/lib/calculations/stock-cover";
import { effectiveCogsFils } from "@/lib/calculations/cost-restatement";

export interface InventoryItemInsight extends ItemInsight {
  item: InventoryItem;
  supplierName: string | null;
}

export interface InventoryInsights {
  /** Items that should be reordered now, soonest stock-out first. */
  reorderSoon: InventoryItemInsight[];
  /** Items ranked by 30-day consumption cost, biggest first. */
  fastMovers: InventoryItemInsight[];
  /** Every active item's insight (for the full table). */
  all: InventoryItemInsight[];
  /**
   * Faults in the item records themselves — near-duplicate category spellings
   * and zero-cost items that recipes depend on. Reported here because this is
   * the page the owner opens to ask what the inventory is telling them, and a
   * split category or a free ingredient makes every figure on it wrong.
   */
  dataQuality: InventoryDataQuality;
  /**
   * The other end of the reorder question: stock that will not be used in the
   * window it was bought for. Insights has always answered "what runs out
   * next"; for a shop losing money, "what is sitting on the shelf" is the
   * more expensive half, and nothing showed it.
   */
  tiedUp: TiedUpStock<InventoryItemInsight>;
  generatedOn: string;
}

/**
 * Consumption rates, stock-out predictions, and reorder suggestions per item,
 * derived from the trailing 30 days of the usage ledger. Count variances are
 * excluded — shrinkage is not demand and would skew the rates.
 */
export async function getInventoryInsights(
  db: SupabaseClient,
): Promise<InventoryInsights> {
  const today = todayInBahrain();
  const from = addDays(today, -29);
  const toExclusive = addDays(today, 1);

  const [usage, items, suppliers, recipeCounts] = await Promise.all([
    listUsageBetween(db, from, toExclusive, ["pos_import", "waste"]),
    listInventoryItems(db),
    listSuppliers(db),
    listRecipeItemCounts(db),
  ]);

  const supplierById = new Map<string, Supplier>(
    suppliers.map((s) => [s.id, s]),
  );
  const eventsByItem = new Map<string, typeof usage>();
  for (const u of usage) {
    const arr = eventsByItem.get(u.inventoryItemId) ?? [];
    arr.push(u);
    eventsByItem.set(u.inventoryItemId, arr);
  }

  const all: InventoryItemInsight[] = items.map((item) => {
    const supplier = item.supplierId
      ? supplierById.get(item.supplierId)
      : undefined;
    const insight = computeItemInsight({
      events: (eventsByItem.get(item.id) ?? []).map((u) => ({
        occurredOn: u.occurredOn,
        qtyBase: u.qtyBase,
        // The restated cost where one applies: the fast-mover ranking is "what
        // this item cost us", and it must be the same figure Profit shows.
        cogsFils: effectiveCogsFils(u),
      })),
      today,
      stockBaseQty: item.stockBaseQty,
      leadTimeDays: supplier?.leadTimeDays ?? 0,
      safetyDays: item.safetyDays,
      unitsPerPurchase: item.unitsPerPurchase,
      basePerStock: item.basePerStock,
    });
    return { ...insight, item, supplierName: supplier?.name ?? null };
  });

  const reorderSoon = all
    .filter((i) => i.reorder)
    .sort(
      (a, b) => (a.daysToStockout ?? Infinity) - (b.daysToStockout ?? Infinity),
    );

  const fastMovers = [...all]
    .filter((i) => i.cogs30Fils > 0)
    .sort((a, b) => b.cogs30Fils - a.cogs30Fils);

  const recipeCountById = new Map(
    recipeCounts.map((r) => [r.inventoryItemId, r.recipeCount]),
  );

  // The 30-day rate, not the 7-day one. A week is the right window for "am I
  // about to run out" and the wrong one for "do I have too much": four
  // trading days in a part-month would read as a collapse in demand and flag
  // half the shelf.
  const tiedUp = tiedUpStockOf<InventoryItemInsight>(
    all.map(
      (i): TiedUpLine<InventoryItemInsight> => ({
        item: i,
        recipeCount: recipeCountById.get(i.item.id) ?? 0,
        stockValueFils: i.item.stockValueFils,
        ...stockCoverOf({
          ratePerDay: i.ratePerDay30,
          stockBaseQty: i.item.stockBaseQty,
          stockValueFils: i.item.stockValueFils,
          leadTimeDays:
            supplierById.get(i.item.supplierId ?? "")?.leadTimeDays ?? 0,
          safetyDays: i.item.safetyDays,
        }),
      }),
    ),
  );

  const dataQuality = inventoryDataQualityOf(
    items.map((i) => ({
      id: i.id,
      name: i.name,
      category: i.category,
      defaultCostFils: i.defaultCostFils,
      lastUnitCostFils: i.lastUnitCostFils,
    })),
    recipeCountById,
  );

  return {
    reorderSoon,
    fastMovers,
    all,
    dataQuality,
    tiedUp,
    generatedOn: today,
  };
}
