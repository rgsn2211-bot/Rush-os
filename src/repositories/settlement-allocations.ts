import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { SettlementAllocation } from "@/types/money";

/**
 * Which receipt retired which accrued day, and by how much.
 *
 * All four writes go through Postgres functions rather than table calls. Each
 * one has to touch `settlement_allocations` and `settlements.retired_fils` and
 * `settlements.status` together — and for a deletion, a cash movement too.
 * Chained PostgREST calls cannot be all-or-nothing, and a half-applied
 * retirement is a day that claims money nobody sent.
 */

/**
 * Retire accrued days with a receipt, oldest first.
 *
 * Returns the amount that could NOT be placed — money that arrived with no
 * accrued day waiting for it. Zero is the ordinary case; anything else means a
 * missing accrual, a payout entered twice, or a platform paying ahead, and the
 * caller is expected to say so rather than discard it.
 *
 * `settlementIds` names the days explicitly, for an owner who knows which ones
 * a payment covers. Left out, days are matched by sales date and never past the
 * receipt's own date.
 */
export async function allocateSettlementPayment(
  db: SupabaseClient,
  paymentId: string,
  actor: string,
  settlementIds?: string[],
): Promise<number> {
  const { data, error } = await db.rpc("allocate_settlement_payment", {
    p_payment_id: paymentId,
    p_settlement_ids: settlementIds ?? null,
    p_actor: actor,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

/** Undo a receipt's allocations, putting every day it touched back. */
export async function unallocateSettlementPayment(
  db: SupabaseClient,
  paymentId: string,
): Promise<number> {
  const { data, error } = await db.rpc("unallocate_settlement_payment", {
    p_payment_id: paymentId,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

/** Un-retire the days, reverse the bank cash-in, delete the entry — atomically. */
export async function deleteSettlementPaymentAtomic(
  db: SupabaseClient,
  paymentId: string,
): Promise<void> {
  const { error } = await db.rpc("delete_settlement_payment", {
    p_payment_id: paymentId,
  });
  if (error) throw error;
}

/** Delete an accrued day and reverse any money it posted. Refuses if allocated. */
export async function deleteSettlementAtomic(
  db: SupabaseClient,
  settlementId: string,
): Promise<void> {
  const { error } = await db.rpc("delete_settlement", {
    p_settlement_id: settlementId,
  });
  if (error) throw error;
}

/** Every allocation made by a given receipt. */
export async function listAllocationsForPayment(
  db: SupabaseClient,
  paymentId: string,
): Promise<SettlementAllocation[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlement_allocations")
        .select("*")
        .eq("settlement_payment_id", paymentId),
    ),
  );
  return data.map(toAllocation);
}

/** Every allocation against a given accrued day. */
export async function listAllocationsForSettlement(
  db: SupabaseClient,
  settlementId: string,
): Promise<SettlementAllocation[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlement_allocations")
        .select("*")
        .eq("settlement_id", settlementId),
    ),
  );
  return data.map(toAllocation);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toAllocation(row: any): SettlementAllocation {
  return {
    id: row.id,
    settlementPaymentId: row.settlement_payment_id,
    settlementId: row.settlement_id,
    amountFils: Number(row.amount_fils),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
