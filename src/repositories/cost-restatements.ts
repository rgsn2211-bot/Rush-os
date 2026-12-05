import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, type DbRow } from "./paged";
import type { CostRestatement, CostingMethod } from "@/types/inventory";

/** Every restatement for one item, oldest first. */
export async function listRestatementsForItem(
  db: SupabaseClient,
  inventoryItemId: string,
): Promise<CostRestatement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("cost_restatements")
      .select("*")
      .eq("inventory_item_id", inventoryItemId)
      .order("seq", { ascending: true }),
  );
  return data.map(toRestatement);
}

/** Only the ones currently in force for an item — the recompute rule's input. */
export async function listAppliedRestatementsForItem(
  db: SupabaseClient,
  inventoryItemId: string,
): Promise<CostRestatement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("cost_restatements")
      .select("*")
      .eq("inventory_item_id", inventoryItemId)
      .eq("status", "applied")
      .order("seq", { ascending: true }),
  );
  return data.map(toRestatement);
}

/** Every restatement, newest first, for the owner's list. */
export async function listAllRestatements(
  db: SupabaseClient,
): Promise<CostRestatement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db.from("cost_restatements").select("*").order("seq", { ascending: false }),
  );
  return data.map(toRestatement);
}

export async function getRestatement(
  db: SupabaseClient,
  id: string,
): Promise<CostRestatement | null> {
  const { data, error } = await db
    .from("cost_restatements")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data ? toRestatement(data) : null;
}

export interface RestatementRowRecord {
  restatementId: string;
  usageId: string;
  cogsBeforeFils: number;
  cogsAfterFils: number;
}

/**
 * What one restatement actually changed, kept even after it is reversed or
 * superseded. The LIVE cost of a row comes from the recompute rule, not from
 * here — this is the audit trail.
 */
export async function listRestatementRows(
  db: SupabaseClient,
  restatementId: string,
): Promise<RestatementRowRecord[]> {
  // `usage_id` rather than orderedById: this table's key is
  // (restatement_id, usage_id) and it has no `id` column. Paging still needs a
  // total order, and within one restatement usage_id is unique.
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("restatement_rows")
      .select("*")
      .eq("restatement_id", restatementId)
      .order("usage_id", { ascending: true }),
  );
  return data.map((row) => ({
    restatementId: row.restatement_id as string,
    usageId: row.usage_id as string,
    cogsBeforeFils: Number(row.cogs_before_fils),
    cogsAfterFils: Number(row.cogs_after_fils),
  }));
}

/**
 * Apply a restatement: the restatement row, every touched usage row's original
 * cost and new cost, the audit rows and the item's forward costing method, in
 * one transaction.
 *
 * Nothing partial is survivable here. Half a period re-costed and half not is
 * worse than no correction at all, because the two halves look equally
 * authoritative.
 */
export async function applyCostRestatement(
  db: SupabaseClient,
  input: {
    inventoryItemId: string;
    fromMethod: CostingMethod;
    toMethod: CostingMethod;
    oldRateFils: number;
    newRateFils: number;
    periodFrom: string;
    periodTo: string;
    note: string | null;
    setItemFixed: boolean;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("apply_cost_restatement", {
    p_item_id: input.inventoryItemId,
    p_from_method: input.fromMethod,
    p_to_method: input.toMethod,
    p_old_rate_fils: input.oldRateFils,
    p_new_rate_fils: input.newRateFils,
    p_period_from: input.periodFrom,
    p_period_to: input.periodTo,
    p_note: input.note,
    p_set_item_fixed: input.setItemFixed,
    p_actor: input.actor,
  });
  if (error) throw error;
  return data as string;
}

/**
 * Reverse a restatement, re-deriving every row it touched from its original
 * cost and whichever restatements remain applied. Safe out of order.
 */
export async function reverseCostRestatement(
  db: SupabaseClient,
  id: string,
  actor: string,
): Promise<void> {
  const { error } = await db.rpc("reverse_cost_restatement", {
    p_id: id,
    p_actor: actor,
  });
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRestatement(row: any): CostRestatement {
  return {
    id: row.id,
    seq: Number(row.seq),
    inventoryItemId: row.inventory_item_id,
    fromMethod: row.from_method,
    toMethod: row.to_method,
    oldRateFils: Number(row.old_rate_fils),
    newRateFils: Number(row.new_rate_fils),
    periodFrom: row.period_from,
    periodTo: row.period_to,
    status: row.status,
    setItemFixed: row.set_item_fixed === true,
    prevMethod: row.prev_method ?? null,
    prevDefaultCostFils:
      row.prev_default_cost === null || row.prev_default_cost === undefined
        ? null
        : Number(row.prev_default_cost),
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    appliedAt: row.applied_at ?? null,
    reversedAt: row.reversed_at ?? null,
  };
}
