import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, type DbRow } from "./paged";
import type {
  CostHistorySource,
  InventoryCostHistory,
} from "@/types/inventory";
import { avgAfterFils } from "@/lib/calculations/cost-history";

export interface InsertCostHistoryInput {
  inventoryItemId: string;
  occurredOn: string;
  sourceType: CostHistorySource;
  sourceId: string | null;
  /** Signed: positive = stock in, negative = stock out. */
  qtyDelta: number;
  valueDeltaFils: number;
  qtyAfter: number;
  valueAfterFils: number;
  /** Per-purchase-unit cost as entered. Purchases only. */
  unitCostFils?: number | null;
  note?: string | null;
}

/**
 * Record one stock movement and the position it left behind.
 *
 * `avg_after` is computed here from the position, so every row's average comes
 * from the same rule — the panel never has to decide what the average of a zero
 * or negative position is.
 */
export async function insertCostHistory(
  db: SupabaseClient,
  input: InsertCostHistoryInput,
): Promise<void> {
  const { error } = await db.from("inventory_cost_history").insert({
    inventory_item_id: input.inventoryItemId,
    occurred_on: input.occurredOn,
    source_type: input.sourceType,
    source_id: input.sourceId,
    qty_delta: input.qtyDelta,
    value_delta: input.valueDeltaFils,
    qty_after: input.qtyAfter,
    value_after: input.valueAfterFils,
    avg_after: avgAfterFils(input.qtyAfter, input.valueAfterFils),
    unit_cost_fils: input.unitCostFils ?? null,
    note: input.note ?? null,
  });
  if (error) throw error;
}

/**
 * One item's movements in the order they were applied.
 *
 * `seq`, not `occurred_on`: the running position in each row is the position as
 * it stood when that movement was applied, so insertion order is the chain.
 * Sorting by business date would put a backdated movement's `qty_after` before
 * movements it already includes, and the running average would stop
 * reconciling. `seq` is already a total order, so no further tiebreaker is
 * needed for a paged read.
 */
export async function listCostHistory(
  db: SupabaseClient,
  inventoryItemId: string,
): Promise<InventoryCostHistory[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("inventory_cost_history")
      .select("*")
      .eq("inventory_item_id", inventoryItemId)
      .order("seq", { ascending: true }),
  );
  return data.map(toCostHistory);
}

/**
 * The movements of SEVERAL items in one read, for rebuilding the position each
 * line of a count must be measured against.
 *
 * A count covers up to 68 items; reading each one's history separately is 68
 * round trips before a single variance is known. Ordered by `seq` for the same
 * reason as `listCostHistory` — and because `seq` is a total order, the paged
 * read stays correct without a tiebreaker.
 */
export async function listCostHistoryForItems(
  db: SupabaseClient,
  inventoryItemIds: string[],
): Promise<InventoryCostHistory[]> {
  if (inventoryItemIds.length === 0) return [];
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("inventory_cost_history")
      .select("*")
      .in("inventory_item_id", inventoryItemIds)
      .order("seq", { ascending: true }),
  );
  return data.map(toCostHistory);
}

/*
 * There is deliberately no delete-by-source here.
 *
 * This ledger is a positional CHAIN: every row records the position it left
 * behind, so removing one in the middle would leave each later row's `qty_after`
 * following from a movement that no longer exists, and the running average could
 * never reconcile again. A reversal — a voided purchase, a reverted waste, an
 * edited receipt — is APPENDED as its own movement, which is also what actually
 * happened to the stock.
 *
 * `inventory_usage` does delete by source, and that is correct there: it is a
 * COGS ledger keyed by source that reports filter on, not a running position.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toCostHistory(row: any): InventoryCostHistory {
  return {
    id: row.id,
    seq: Number(row.seq),
    inventoryItemId: row.inventory_item_id,
    occurredOn: row.occurred_on,
    sourceType: row.source_type,
    sourceId: row.source_id ?? null,
    qtyDelta: Number(row.qty_delta),
    valueDeltaFils: Number(row.value_delta),
    // Null is meaningful here: a backfilled row has no known position. Number()
    // would turn it into 0 and claim the item was empty.
    qtyAfter: row.qty_after === null ? null : Number(row.qty_after),
    valueAfterFils: row.value_after === null ? null : Number(row.value_after),
    avgAfterFils: row.avg_after === null ? null : Number(row.avg_after),
    unitCostFils: row.unit_cost_fils === null ? null : Number(row.unit_cost_fils),
    note: row.note,
    createdAt: row.created_at,
  };
}
