import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { CommissionRecompute } from "@/types/delivery";

/** Recompute history, newest first. */
export async function listCommissionRecomputes(
  db: SupabaseClient,
): Promise<CommissionRecompute[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("commission_recomputes")
        .select("*")
        .order("created_at", { ascending: false }),
    ),
  );
  return data.map(toRecompute);
}

/**
 * Re-accrue a platform's commission over a period from its rate history.
 *
 * One transaction: every settlement it moves, its delivery-line snapshot, and
 * the before/after audit rows. Half of this applied would leave the receivable
 * disagreeing with the commission the P&L reads.
 */
export async function recomputePlatformCommission(
  db: SupabaseClient,
  input: {
    platformId: string;
    periodFrom: string;
    periodTo: string;
    note: string | null;
    actor: string;
  },
): Promise<string> {
  const { data, error } = await db.rpc("recompute_platform_commission", {
    p_platform_id: input.platformId,
    p_period_from: input.periodFrom,
    p_period_to: input.periodTo,
    p_note: input.note,
    p_actor: input.actor,
  });
  if (error) throw error;
  return data as string;
}

export async function reverseCommissionRecompute(
  db: SupabaseClient,
  id: string,
  actor: string,
): Promise<number> {
  const { data, error } = await db.rpc("reverse_commission_recompute", {
    p_id: id,
    p_actor: actor,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRecompute(row: any): CommissionRecompute {
  return {
    id: row.id,
    platformId: row.platform_id ?? null,
    platform: row.platform,
    periodFrom: row.period_from,
    periodTo: row.period_to,
    status: row.status,
    dayCount: row.day_count,
    deltaFils: Number(row.delta_fils),
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    reversedAt: row.reversed_at ?? null,
  };
}
