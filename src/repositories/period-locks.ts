import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, type DbRow } from "./paged";
import type { PeriodLock } from "@/types/money";

/**
 * Closing and re-opening the books.
 *
 * The enforcement is not here: triggers on the ledger tables refuse a write
 * that would change a closed period, so there is no path around the rule —
 * including a path nobody has written yet. This only records the decision.
 */

/**
 * Every close and re-open, newest first.
 *
 * Ordered by `seq`, the table's own monotonic counter, and not by `created_at`:
 * `now()` is the transaction's start time, so two changes in one transaction
 * share a timestamp and the newer one cannot be told from the older.
 */
export async function listPeriodLocks(
  db: SupabaseClient,
): Promise<PeriodLock[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db.from("period_locks").select("*").order("seq", { ascending: false }),
  );
  return data.map(toPeriodLock);
}

/** Close the books through a date. Returns the new record's id. */
export async function setPeriodLock(
  db: SupabaseClient,
  lockedThrough: string,
  note: string | null,
  actor: string,
): Promise<string> {
  const { data, error } = await db.rpc("set_period_lock", {
    p_locked_through: lockedThrough,
    p_note: note,
    p_actor: actor,
  });
  if (error) throw error;
  return String(data);
}

/** Re-open every period, as a recorded act. */
export async function clearPeriodLock(
  db: SupabaseClient,
  note: string | null,
  actor: string,
): Promise<string> {
  const { data, error } = await db.rpc("clear_period_lock", {
    p_note: note,
    p_actor: actor,
  });
  if (error) throw error;
  return String(data);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toPeriodLock(row: any): PeriodLock {
  return {
    id: row.id,
    lockedThrough: row.locked_through ?? null,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
