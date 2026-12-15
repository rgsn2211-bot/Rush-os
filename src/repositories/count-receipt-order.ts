/**
 * The owner's saved answer to "did this delivery arrive before or after the
 * shelf was counted?", per (count, purchase) pair.
 *
 * Why it is stored at all, when the earlier design deliberately threw it away:
 * the earlier design asked the question again on every re-run. For a historical
 * count there is no timestamp and never will be, so the owner was being asked
 * to remember, weeks later, something nobody wrote down — and two different
 * re-run buttons could therefore book two different sets of figures for the
 * same count. Saving it makes the question asked once and answered for good.
 *
 * The staleness worry that motivated discarding it is real but belongs
 * elsewhere: a judgement about one fixed pair of events does not rot, and what
 * CAN invalidate it — a change to either event — now raises the count-impact
 * warning, with a re-run offered. See `src/services/count-impact.ts`.
 *
 * Owner-only at the database (migration 20260820): a worker can neither read
 * nor write this table, because the answer moves what a count books as a loss.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, type DbRow } from "./paged";

export interface SavedReceiptOrder {
  purchaseId: string;
  /** True: the goods arrived after the shelf was counted. */
  arrivedAfter: boolean;
  decidedBy: string | null;
  decidedAt: string;
}

/**
 * Every saved decision for one count, keyed by purchase id.
 *
 * Returned as a Map because that is the shape `resolveSameDayOrder` consumes,
 * and because the primary key guarantees at most one row per purchase — so a
 * Map loses nothing a list would have carried.
 */
export async function listSavedReceiptOrder(
  db: SupabaseClient,
  countId: string,
): Promise<Map<string, SavedReceiptOrder>> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("count_receipt_order")
      .select("purchase_id, arrived_after, decided_by, decided_at")
      .eq("count_id", countId)
      // No `id` column: the key is the pair. See `listCountsDecidedForPurchase`.
      .order("purchase_id", { ascending: true }),
  );
  return new Map(
    data.map((r) => [
      String(r.purchase_id),
      {
        purchaseId: String(r.purchase_id),
        arrivedAfter: Boolean(r.arrived_after),
        decidedBy: r.decided_by === null ? null : String(r.decided_by),
        decidedAt: String(r.decided_at),
      },
    ]),
  );
}

/** Just the boolean per purchase — what the resolver needs and nothing more. */
export async function savedReceiptOrderFlags(
  db: SupabaseClient,
  countId: string,
): Promise<Map<string, boolean>> {
  const saved = await listSavedReceiptOrder(db, countId);
  return new Map([...saved].map(([id, s]) => [id, s.arrivedAfter]));
}

/*
 * There is deliberately no writer here.
 *
 * The owner's answers are written by `save_count_receipt_order`, inside the
 * same transaction as the stock adjustment they were measured with — a
 * successful count must never be left without the answers it was planned from,
 * and answers must never survive an approval that failed. A second writer on
 * this side would be a way to break that by accident, so the only ways in are
 * `apply_count_approval` and `apply_count_edit`.
 */

/**
 * Which counts hold a saved decision about this purchase.
 *
 * Used when a delivery's date or time is corrected: the counts that recorded an
 * answer about it are precisely the ones whose figures that correction can
 * invalidate.
 */
export async function listCountsDecidedForPurchase(
  db: SupabaseClient,
  purchaseId: string,
): Promise<string[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    db
      .from("count_receipt_order")
      .select("count_id")
      .eq("purchase_id", purchaseId)
      // This table's key is the (count, purchase) pair, so there is no `id`
      // for `orderedById` to use. Ordering on the pair keeps paging total.
      .order("count_id", { ascending: true })
      .order("purchase_id", { ascending: true }),
  );
  return [...new Set(data.map((r) => String(r.count_id)))];
}

/**
 * Forget the saved answer for one (count, delivery) pair.
 *
 * The way back out of a judgement that has been overtaken by a fact. A saved
 * answer outranks the recorded times on purpose — it is what the owner decided
 * about two specific events — but once a real arrival time exists for that
 * delivery, the judgement it replaced is no longer the best evidence
 * available. Deleting the row lets the times decide; it does not record a
 * different answer, because "I no longer claim to know" and "it arrived
 * before" are different statements.
 */
export async function forgetReceiptOrder(
  db: SupabaseClient,
  countId: string,
  purchaseId: string,
): Promise<void> {
  const { error } = await db
    .from("count_receipt_order")
    .delete()
    .eq("count_id", countId)
    .eq("purchase_id", purchaseId);
  if (error) throw new Error(error.message);
}
