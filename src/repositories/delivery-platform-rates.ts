import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { DeliveryPlatformRate } from "@/types/delivery";

export interface InsertRateInput {
  platformId: string;
  effectiveFrom: string;
  commissionBps: number;
  fixedFeeFils: number;
  note?: string | null;
  createdBy: string;
}

/** Every recorded rate for one platform, newest first. */
export async function listRatesForPlatform(
  db: SupabaseClient,
  platformId: string,
): Promise<DeliveryPlatformRate[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("delivery_platform_rates")
        .select("*")
        .eq("platform_id", platformId)
        .order("effective_from", { ascending: false }),
    ),
  );
  return data.map(toRate);
}

/** Every recorded rate, for building a date→rate lookup across platforms. */
export async function listAllRates(
  db: SupabaseClient,
): Promise<DeliveryPlatformRate[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("delivery_platform_rates")
        .select("*")
        .order("platform_id")
        .order("effective_from", { ascending: false }),
    ),
  );
  return data.map(toRate);
}

export async function insertRate(
  db: SupabaseClient,
  input: InsertRateInput,
): Promise<DeliveryPlatformRate> {
  const { data, error } = await db
    .from("delivery_platform_rates")
    .insert({
      platform_id: input.platformId,
      effective_from: input.effectiveFrom,
      commission_bps: input.commissionBps,
      fixed_fee_fils: input.fixedFeeFils,
      note: input.note ?? null,
      created_by: input.createdBy,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toRate(data);
}

export async function deleteRate(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db
    .from("delivery_platform_rates")
    .delete()
    .eq("id", id);
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toRate(row: any): DeliveryPlatformRate {
  return {
    id: row.id,
    platformId: row.platform_id,
    effectiveFrom: row.effective_from,
    commissionBps: row.commission_bps,
    fixedFeeFils: Number(row.fixed_fee_fils),
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  };
}
