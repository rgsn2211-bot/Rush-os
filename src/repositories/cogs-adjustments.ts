import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * An owner-entered correction to a period's cost of goods, for cost the usage
 * ledger cannot see. Value-only — it never moves stock.
 */
export interface CogsAdjustment {
  id: string;
  effectiveOn: string;
  /** Signed: positive increases COGS, negative decreases it. */
  amountFils: number;
  inventoryItemId: string | null;
  reason: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface InsertCogsAdjustmentInput {
  effectiveOn: string;
  amountFils: number;
  inventoryItemId?: string | null;
  reason: string;
  note?: string | null;
  createdBy: string;
}

export async function insertCogsAdjustment(
  db: SupabaseClient,
  input: InsertCogsAdjustmentInput,
): Promise<CogsAdjustment> {
  const { data, error } = await db
    .from("cogs_adjustments")
    .insert({
      effective_on: input.effectiveOn,
      amount_fils: input.amountFils,
      inventory_item_id: input.inventoryItemId ?? null,
      reason: input.reason,
      note: input.note ?? null,
      created_by: input.createdBy,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toCogsAdjustment(data);
}

/** Adjustments in [fromInclusive, toExclusive) — the report convention. */
export async function listCogsAdjustmentsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<CogsAdjustment[]> {
  const { data, error } = await db
    .from("cogs_adjustments")
    .select("*")
    .gte("effective_on", fromInclusive)
    .lt("effective_on", toExclusive);

  if (error) throw error;
  return (data ?? []).map(toCogsAdjustment);
}

/** Hard delete: reversing an adjustment means it never happened. */
export async function deleteCogsAdjustment(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("cogs_adjustments").delete().eq("id", id);
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toCogsAdjustment(row: any): CogsAdjustment {
  return {
    id: row.id,
    effectiveOn: row.effective_on,
    amountFils: Number(row.amount_fils),
    inventoryItemId: row.inventory_item_id ?? null,
    reason: row.reason,
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  };
}
