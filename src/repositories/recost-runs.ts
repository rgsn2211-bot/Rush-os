import type { SupabaseClient } from "@supabase/supabase-js";

export type RecostRunStatus = "running" | "completed" | "failed";

export interface RecostRun {
  id: string;
  inventoryItemId: string;
  fromDate: string;
  openingBaseQty: number;
  openingValueFils: number;
  rowsTouched: number;
  status: RecostRunStatus;
  triggerSource: string | null;
  triggerId: string | null;
  failureReason: string | null;
  triggeredBy: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface InsertRecostRunInput {
  inventoryItemId: string;
  fromDate: string;
  openingBaseQty: number;
  openingValueFils: number;
  triggerSource?: string | null;
  triggerId?: string | null;
  triggeredBy?: string | null;
}

/** Open the audit row. Written BEFORE any mutation so a crash is recoverable. */
export async function insertRecostRun(
  db: SupabaseClient,
  input: InsertRecostRunInput,
): Promise<RecostRun> {
  const { data, error } = await db
    .from("recost_runs")
    .insert({
      inventory_item_id: input.inventoryItemId,
      from_date: input.fromDate,
      opening_base_qty: input.openingBaseQty,
      opening_value_fils: input.openingValueFils,
      status: "running",
      trigger_source: input.triggerSource ?? null,
      trigger_id: input.triggerId ?? null,
      triggered_by: input.triggeredBy ?? null,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toRecostRun(data);
}

export async function completeRecostRun(
  db: SupabaseClient,
  id: string,
  rowsTouched: number,
): Promise<void> {
  const { error } = await db
    .from("recost_runs")
    .update({
      status: "completed",
      rows_touched: rowsTouched,
      completed_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (error) throw error;
}

export async function failRecostRun(
  db: SupabaseClient,
  id: string,
  reason: string,
): Promise<void> {
  const { error } = await db
    .from("recost_runs")
    .update({
      status: "failed",
      failure_reason: reason.slice(0, 500),
      completed_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (error) throw error;
}

/**
 * Runs that never finished — a crashed replay, or one that threw. Each one
 * means an item's costs may be half-corrected, so the owner is alerted and can
 * re-run it.
 */
export async function listOpenRecostRuns(
  db: SupabaseClient,
): Promise<RecostRun[]> {
  const { data, error } = await db
    .from("recost_runs")
    .select("*")
    .neq("status", "completed");

  if (error) throw error;
  return (data ?? []).map(toRecostRun);
}

/** Unfinished runs for one item — checked before starting another. */
export async function listOpenRecostRunsForItem(
  db: SupabaseClient,
  inventoryItemId: string,
): Promise<RecostRun[]> {
  const { data, error } = await db
    .from("recost_runs")
    .select("*")
    .eq("inventory_item_id", inventoryItemId)
    .neq("status", "completed");

  if (error) throw error;
  return (data ?? []).map(toRecostRun);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRecostRun(row: any): RecostRun {
  return {
    id: row.id,
    inventoryItemId: row.inventory_item_id,
    fromDate: row.from_date,
    openingBaseQty: Number(row.opening_base_qty),
    openingValueFils: Number(row.opening_value_fils),
    rowsTouched: Number(row.rows_touched ?? 0),
    status: row.status,
    triggerSource: row.trigger_source ?? null,
    triggerId: row.trigger_id ?? null,
    failureReason: row.failure_reason ?? null,
    triggeredBy: row.triggered_by ?? null,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null,
  };
}
