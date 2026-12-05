import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { CostHistorySource, InventoryItem } from "@/types/inventory";
import { insertCostHistory } from "./inventory-cost-history";
import type { InventoryItemCreateInput } from "@/lib/validators/inventory";

export async function listInventoryItems(
  db: SupabaseClient,
): Promise<InventoryItem[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_items")
        .select("*")
        .neq("status", "voided")
        .order("name"),
    ),
  );
  return data.map(toInventoryItem);
}

export async function getInventoryItem(
  db: SupabaseClient,
  id: string,
): Promise<InventoryItem | null> {
  const { data, error } = await db
    .from("inventory_items")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toInventoryItem(data);
}

export async function insertInventoryItem(
  db: SupabaseClient,
  input: InventoryItemCreateInput,
  createdBy: string,
): Promise<InventoryItem> {
  const { data, error } = await db
    .from("inventory_items")
    .insert({
      name: input.name,
      category: input.category ?? null,
      base_unit: input.baseUnit,
      stock_unit: input.stockUnit,
      base_per_stock: input.basePerStock,
      purchase_unit: input.purchaseUnit,
      units_per_purchase: input.unitsPerPurchase,
      expiry: input.expiry,
      tracks_open: input.tracksOpen,
      shelf_life_days: input.shelfLifeDays ?? null,
      open_life_days: input.openLifeDays ?? null,
      min_base_qty: input.minBaseQty,
      max_base_qty: input.maxBaseQty ?? null,
      safety_days: input.safetyDays,
      supplier_id: input.supplierId ?? null,
      default_cost_fils: input.defaultCostFils,
      costing_method: input.costingMethod,
      created_by: createdBy,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toInventoryItem(data);
}

export async function updateInventoryItem(
  db: SupabaseClient,
  id: string,
  input: Partial<InventoryItemCreateInput>,
): Promise<InventoryItem> {
  const updates: Record<string, unknown> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.category !== undefined) updates.category = input.category ?? null;
  if (input.baseUnit !== undefined) updates.base_unit = input.baseUnit;
  if (input.stockUnit !== undefined) updates.stock_unit = input.stockUnit;
  if (input.basePerStock !== undefined)
    updates.base_per_stock = input.basePerStock;
  if (input.purchaseUnit !== undefined)
    updates.purchase_unit = input.purchaseUnit;
  if (input.unitsPerPurchase !== undefined)
    updates.units_per_purchase = input.unitsPerPurchase;
  if (input.expiry !== undefined) updates.expiry = input.expiry;
  if (input.tracksOpen !== undefined) updates.tracks_open = input.tracksOpen;
  if (input.shelfLifeDays !== undefined)
    updates.shelf_life_days = input.shelfLifeDays ?? null;
  if (input.openLifeDays !== undefined)
    updates.open_life_days = input.openLifeDays ?? null;
  if (input.minBaseQty !== undefined) updates.min_base_qty = input.minBaseQty;
  if (input.maxBaseQty !== undefined)
    updates.max_base_qty = input.maxBaseQty ?? null;
  if (input.safetyDays !== undefined) updates.safety_days = input.safetyDays;
  if (input.supplierId !== undefined)
    updates.supplier_id = input.supplierId ?? null;
  if (input.defaultCostFils !== undefined)
    updates.default_cost_fils = input.defaultCostFils;
  if (input.costingMethod !== undefined)
    updates.costing_method = input.costingMethod;

  const { data, error } = await db
    .from("inventory_items")
    .update(updates)
    .eq("id", id)
    .select("*")
    .single();

  if (error) throw error;
  return toInventoryItem(data);
}

/**
 * What moved the stock, so the movement can be recorded as it happens.
 *
 * Required, not optional: an item's average cost had no history at all because
 * every writer overwrote `stock_value_fils` in place, and three items now carry
 * averages nobody can explain. Making this an argument means the compiler finds
 * any new writer that would do the same.
 */
export interface StockMovement {
  sourceType: CostHistorySource;
  /** The record that caused it. Null only for an opening position. */
  sourceId: string | null;
  /** BUSINESS date of the movement, not when the row is written. */
  occurredOn: string;
  /** The position before, which the caller has already read. */
  qtyBefore: number;
  valueBeforeFils: number;
  /** Per-purchase-unit cost as entered. Purchases only. */
  unitCostFils?: number | null;
  note?: string | null;
}

export async function adjustStock(
  db: SupabaseClient,
  id: string,
  newBaseQty: number,
  newValueFils: number,
  movement: StockMovement,
  /**
   * When the caller knows the current unit cost (e.g. it just consumed at a
   * positive-stock average), persist it as the fallback for future
   * past-zero consumption. Omit to leave the stored value untouched.
   */
  lastUnitCostFils?: number,
): Promise<void> {
  const updates: Record<string, number> = {
    stock_base_qty: newBaseQty,
    stock_value_fils: newValueFils,
  };
  if (lastUnitCostFils !== undefined && lastUnitCostFils >= 0) {
    updates.last_unit_cost_fils = lastUnitCostFils;
  }

  const { error } = await db
    .from("inventory_items")
    .update(updates)
    .eq("id", id);

  if (error) throw error;

  /*
   * The history row goes in after the stock write, so a failed update never
   * leaves a movement claiming stock moved when it did not. The other order —
   * history first — would be worse: the ledger would gain an entry for
   * something that never happened, and the panel's running average would stop
   * reconciling with the item for good.
   *
   * A failure BETWEEN them leaves the stock changed with no history row, which
   * the panel shows as an unexplained gap rather than a wrong figure. Closing
   * that needs both writes in one transaction; see the B0 entry for
   * `updatePurchase`.
   */
  await insertCostHistory(db, {
    inventoryItemId: id,
    occurredOn: movement.occurredOn,
    sourceType: movement.sourceType,
    sourceId: movement.sourceId,
    qtyDelta: newBaseQty - movement.qtyBefore,
    valueDeltaFils: newValueFils - movement.valueBeforeFils,
    qtyAfter: newBaseQty,
    valueAfterFils: newValueFils,
    unitCostFils: movement.unitCostFils ?? null,
    note: movement.note ?? null,
  });
}

export async function voidInventoryItem(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db
    .from("inventory_items")
    .update({ status: "voided" })
    .eq("id", id);

  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toInventoryItem(row: any): InventoryItem {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    baseUnit: row.base_unit,
    stockUnit: row.stock_unit,
    basePerStock: Number(row.base_per_stock),
    purchaseUnit: row.purchase_unit,
    unitsPerPurchase: Number(row.units_per_purchase),
    expiry: row.expiry,
    tracksOpen: row.tracks_open,
    shelfLifeDays: row.shelf_life_days,
    openLifeDays: row.open_life_days,
    minBaseQty: Number(row.min_base_qty),
    maxBaseQty: row.max_base_qty != null ? Number(row.max_base_qty) : null,
    safetyDays: row.safety_days,
    supplierId: row.supplier_id,
    stockBaseQty: Number(row.stock_base_qty),
    stockValueFils: Number(row.stock_value_fils),
    lastUnitCostFils: Number(row.last_unit_cost_fils ?? 0),
    defaultCostFils: Number(row.default_cost_fils),
    costingMethod: row.costing_method,
    status: row.status,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
