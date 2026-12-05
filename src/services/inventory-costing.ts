import type { SupabaseClient } from "@supabase/supabase-js";
import type { InventoryItem } from "@/types/inventory";
import {
  annotateCostHistory,
  type CostHistoryRow,
} from "@/lib/calculations/cost-history";
import { getInventoryItem } from "@/repositories/inventory-items";
import { listCostHistory } from "@/repositories/inventory-cost-history";
import { getPurchase, getPurchaseItems } from "@/repositories/purchases";
import { listSuppliers } from "@/repositories/suppliers";

/**
 * The unit cost (fils per base unit) to use when consuming an item past zero.
 *
 * Chain: live weighted average while stock is positive → the last known
 * average persisted on the item → the owner-entered default cost. Never
 * negative; may be fractional fils (totals are rounded once per line).
 */
export function fallbackUnitCostFils(item: InventoryItem): number {
  if (item.stockBaseQty > 0 && item.stockValueFils > 0) {
    return item.stockValueFils / item.stockBaseQty;
  }
  if (item.lastUnitCostFils > 0) return item.lastUnitCostFils;
  return item.defaultCostFils;
}

/**
 * One item's cost history, enriched for the breakdown panel.
 *
 * Answers the question the audit had to answer by hand: how did this item's
 * average cost get where it is, and which entry is wrong? Each row carries the
 * position before and after, the cost per base unit it brought in, and any
 * flags worth looking at (see `annotateCostHistory`).
 */
export interface CostBreakdownRow extends CostHistoryRow {
  /** Supplier on the purchase, when there is one recorded. */
  supplierName: string | null;
  /** Quantity in PURCHASE units, as it was entered ("2 cases"). */
  purchaseQty: number | null;
  /** True when the running position was never recorded (backfilled rows). */
  preHistory: boolean;
}

export interface CostBreakdown {
  rows: CostBreakdownRow[];
  /**
   * Whether the chain reconciles with the item's own stock figures.
   *
   * Shown rather than hidden: a panel that silently disagrees with the item it
   * describes is worse than one that says so. It can legitimately be false on
   * an item whose history predates the ledger.
   */
  reconciles: boolean;
  itemQtyBase: number;
  itemValueFils: number;
}

export async function getItemCostBreakdown(
  db: SupabaseClient,
  itemId: string,
): Promise<CostBreakdown | null> {
  const item = await getInventoryItem(db, itemId);
  if (!item) return null;

  const history = await listCostHistory(db, itemId);
  const annotated = annotateCostHistory(history, {
    unitsPerPurchase: item.unitsPerPurchase,
    basePerStock: item.basePerStock,
  });

  // Purchase details for the rows that have them, read once rather than per row.
  const purchaseIds = [
    ...new Set(
      history
        .filter((h) => h.sourceType === "purchase" && h.sourceId)
        .map((h) => h.sourceId as string),
    ),
  ];
  const suppliers = purchaseIds.length > 0 ? await listSuppliers(db) : [];
  const supplierNames = new Map(suppliers.map((s) => [s.id, s.name]));

  const purchaseInfo = new Map<
    string,
    { supplierName: string | null; purchaseQty: number | null }
  >();
  for (const purchaseId of purchaseIds) {
    const purchase = await getPurchase(db, purchaseId);
    if (!purchase) continue;
    const lines = await getPurchaseItems(db, purchaseId);
    const line = lines.find((l) => l.inventoryItemId === itemId);
    purchaseInfo.set(purchaseId, {
      supplierName: purchase.supplierId
        ? (supplierNames.get(purchase.supplierId) ?? null)
        : null,
      purchaseQty: line?.purchaseQty ?? null,
    });
  }

  const rows: CostBreakdownRow[] = annotated.map((row) => {
    const info = row.sourceId ? purchaseInfo.get(row.sourceId) : undefined;
    return {
      ...row,
      supplierName: info?.supplierName ?? null,
      purchaseQty: info?.purchaseQty ?? null,
      preHistory: row.qtyAfter === null,
    };
  });

  const totalQty = history.reduce((sum, h) => sum + h.qtyDelta, 0);
  const totalValue = history.reduce((sum, h) => sum + h.valueDeltaFils, 0);

  return {
    rows,
    reconciles:
      closeTo(totalQty, item.stockBaseQty) &&
      totalValue === item.stockValueFils,
    itemQtyBase: item.stockBaseQty,
    itemValueFils: item.stockValueFils,
  };
}

/**
 * The highest price per base unit ever paid for an item, from its cost history.
 *
 * The one figure that makes a wrong average self-evident: a weighted average
 * cannot exceed the highest price ever paid, so an average above this came from
 * a count revaluing stock in place or from seeded opening stock — and every
 * past sale of the item is mis-costed. Three items are in that state.
 *
 * Null when no purchase in the history carries a usable rate.
 */
export async function getHighestPurchaseRateFils(
  db: SupabaseClient,
  itemId: string,
): Promise<number | null> {
  const item = await getInventoryItem(db, itemId);
  if (!item) return null;
  const rows = annotateCostHistory(await listCostHistory(db, itemId), {
    unitsPerPurchase: item.unitsPerPurchase,
    basePerStock: item.basePerStock,
  });
  return rows.reduce<number | null>((max, r) => {
    if (r.sourceType !== "purchase" || r.perBaseFils === null) return max;
    if (r.perBaseFils <= 0) return max;
    return max === null || r.perBaseFils > max ? r.perBaseFils : max;
  }, null);
}

/** Quantities are numeric, so compare them with a tolerance, not with ===. */
function closeTo(a: number, b: number): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) / scale < 1e-9;
}
