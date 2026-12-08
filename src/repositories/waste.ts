import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { WasteLog, WasteLogWithDetails } from "@/types/inventory";
import { bahrainDayRange } from "@/lib/dates";

export interface InsertWasteLogInput {
  inventoryItemId: string;
  baseQty: number;
  reason: string;
  notes?: string;
  /** Business date the loss is reported on. */
  effectiveOn: string;
  createdBy: string;
}

export async function insertWasteLog(
  db: SupabaseClient,
  input: InsertWasteLogInput,
): Promise<WasteLog> {
  const { data, error } = await db
    .from("waste_logs")
    .insert({
      inventory_item_id: input.inventoryItemId,
      base_qty: input.baseQty,
      reason: input.reason,
      notes: input.notes ?? null,
      effective_on: input.effectiveOn,
      created_by: input.createdBy,
      status: "needs_review",
    })
    .select("*")
    .single();

  if (error) throw error;
  return toWasteLog(data);
}

export async function listWasteLogs(
  db: SupabaseClient,
): Promise<WasteLogWithDetails[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("waste_logs")
        .select("*")
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );
  return enrichWasteLogs(db, data.map(toWasteLog));
}

export async function listPendingWasteLogs(
  db: SupabaseClient,
): Promise<WasteLogWithDetails[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("waste_logs")
        .select("*")
        .eq("status", "needs_review")
        .order("created_at", { ascending: false }),
    ),
  );
  return enrichWasteLogs(db, data.map(toWasteLog));
}

/**
 * Waste that is recorded but not yet deducted from stock.
 *
 * The mirror of `listUnlandedReceiptLines`: the spoiled stock is already off
 * the shelf, so a count taken afterwards must include the loss in its expected
 * position — otherwise the count books the missing stock as shrinkage and the
 * waste approval then deducts it a second time.
 *
 * Quantity and date only; the value is set at approval from the item's average.
 */
export interface UnappliedWasteLine {
  wasteLogId: string;
  inventoryItemId: string;
  /** Business date the loss is reported on. */
  effectiveOn: string;
  baseQty: number;
}

export async function listUnappliedWasteLines(
  db: SupabaseClient,
): Promise<UnappliedWasteLine[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("waste_logs")
        .select("id, inventory_item_id, effective_on, occurred_at, base_qty")
        .eq("status", "needs_review"),
    ),
  );
  return data.map((r) => ({
    wasteLogId: String(r.id),
    inventoryItemId: String(r.inventory_item_id),
    // `effective_on` is the business date; fall back to the day it was logged
    // for rows written before that column existed.
    effectiveOn: String(
      r.effective_on ?? String(r.occurred_at ?? "").slice(0, 10),
    ),
    baseQty: Number(r.base_qty),
  }));
}

/** Non-voided waste logs that occurred on a given date, with item + submitter names. */
export async function listWasteLogsForDate(
  db: SupabaseClient,
  date: string,
): Promise<WasteLogWithDetails[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("waste_logs")
        .select("*")
        .gte("occurred_at", bahrainDayRange(date).startInclusive)
        .lt("occurred_at", bahrainDayRange(date).endExclusive)
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );
  return enrichWasteLogs(db, data.map(toWasteLog));
}

export async function listWorkerTodayWaste(
  db: SupabaseClient,
  userId: string,
): Promise<WasteLog[]> {
  const today = new Date().toISOString().split("T")[0];
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("waste_logs")
        .select("*")
        .eq("created_by", userId)
        .gte("occurred_at", bahrainDayRange(today).startInclusive)
        .lt("occurred_at", bahrainDayRange(today).endExclusive)
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );
  return data.map(toWasteLog);
}

export async function getWasteLog(
  db: SupabaseClient,
  id: string,
): Promise<WasteLog | null> {
  const { data, error } = await db
    .from("waste_logs")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toWasteLog(data);
}

/** One waste log with item + submitter details, for the owner detail page. */
export async function getWasteLogWithDetails(
  db: SupabaseClient,
  id: string,
): Promise<WasteLogWithDetails | null> {
  const log = await getWasteLog(db, id);
  if (!log) return null;
  const [enriched] = await enrichWasteLogs(db, [log]);
  return enriched;
}

/** Owner edits to the entry itself (quantity, reason, note, business date). */
export async function updateWasteLogFields(
  db: SupabaseClient,
  id: string,
  input: {
    baseQty?: number;
    reason?: string;
    notes?: string | null;
    effectiveOn?: string;
  },
): Promise<void> {
  const updates: Record<string, unknown> = {};
  if (input.baseQty !== undefined) updates.base_qty = input.baseQty;
  if (input.reason !== undefined) updates.reason = input.reason;
  if (input.notes !== undefined) updates.notes = input.notes;
  if (input.effectiveOn !== undefined) updates.effective_on = input.effectiveOn;
  if (Object.keys(updates).length === 0) return;

  const { error } = await db.from("waste_logs").update(updates).eq("id", id);

  if (error) throw error;
}

export async function updateWasteStatus(
  db: SupabaseClient,
  id: string,
  status: string,
  reviewedBy: string,
  valueFils: number,
  consumedBaseQty?: number,
): Promise<void> {
  const updates: Record<string, unknown> = {
    status,
    value_fils: valueFils,
    reviewed_by: reviewedBy,
    reviewed_at: new Date().toISOString(),
  };
  if (consumedBaseQty !== undefined) {
    updates.consumed_base_qty = consumedBaseQty;
  }

  const { error } = await db.from("waste_logs").update(updates).eq("id", id);

  if (error) throw error;
}

export async function deleteWasteLog(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("waste_logs").delete().eq("id", id);
  if (error) throw error;
}

/**
 * Add item and submitter names to a set of waste logs. Owner-only — relies on
 * owner RLS access to inventory_items and profiles. Done as two batched lookups
 * (mirrors the profile join in the complimentary repository).
 */
async function enrichWasteLogs(
  db: SupabaseClient,
  logs: WasteLog[],
): Promise<WasteLogWithDetails[]> {
  const itemIds = [...new Set(logs.map((l) => l.inventoryItemId))];
  const creatorIds = [
    ...new Set(logs.map((l) => l.createdBy).filter(Boolean)),
  ] as string[];

  const itemMap = new Map<
    string,
    { name: string; stockUnit: string; basePerStock: number }
  >();
  if (itemIds.length > 0) {
    const items = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db
          .from("inventory_items")
          .select("id, name, stock_unit, base_per_stock")
          .in("id", itemIds),
      ),
    );
    if (items) {
      for (const it of items) {
        itemMap.set(it.id, {
          name: it.name,
          stockUnit: it.stock_unit,
          basePerStock: Number(it.base_per_stock),
        });
      }
    }
  }

  const nameMap = new Map<string, string>();
  if (creatorIds.length > 0) {
    const profiles = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db.from("profiles").select("id, display_name").in("id", creatorIds),
      ),
    );
    if (profiles) {
      for (const p of profiles) nameMap.set(p.id, p.display_name);
    }
  }

  return logs.map((l) => {
    const item = itemMap.get(l.inventoryItemId);
    return {
      ...l,
      itemName: item?.name ?? null,
      stockUnit: item?.stockUnit ?? null,
      basePerStock: item?.basePerStock ?? 1,
      submitterName: (l.createdBy && nameMap.get(l.createdBy)) ?? null,
    };
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toWasteLog(row: any): WasteLog {
  return {
    id: row.id,
    inventoryItemId: row.inventory_item_id,
    baseQty: Number(row.base_qty),
    valueFils: Number(row.value_fils),
    consumedBaseQty:
      row.consumed_base_qty != null ? Number(row.consumed_base_qty) : null,
    reason: row.reason,
    notes: row.notes,
    occurredAt: row.occurred_at,
    effectiveOn: row.effective_on ?? null,
    status: row.status,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
