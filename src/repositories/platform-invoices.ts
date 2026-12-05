import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { PlatformInvoiceRow } from "@/types/money";

export interface InsertInvoiceInput {
  channel: "card" | "delivery" | "benefitpay";
  platform: string | null;
  periodFrom: string;
  periodTo: string;
  reference: string | null;
  totalFils: number;
  note: string | null;
  platformId: string | null;
  createdBy: string;
}

export async function listPlatformInvoices(
  db: SupabaseClient,
): Promise<PlatformInvoiceRow[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("platform_invoices")
        .select("*")
        .order("period_to", { ascending: false }),
    ),
  );
  return data.map(toInvoice);
}

export async function insertPlatformInvoice(
  db: SupabaseClient,
  input: InsertInvoiceInput,
): Promise<PlatformInvoiceRow> {
  const { data, error } = await db
    .from("platform_invoices")
    .insert({
      channel: input.channel,
      platform: input.platform,
      platform_id: input.platformId,
      period_from: input.periodFrom,
      period_to: input.periodTo,
      reference: input.reference,
      total_fils: input.totalFils,
      note: input.note,
      created_by: input.createdBy,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toInvoice(data);
}

export async function deletePlatformInvoice(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("platform_invoices").delete().eq("id", id);
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toInvoice(row: any): PlatformInvoiceRow {
  return {
    id: row.id,
    platformId: row.platform_id ?? null,
    channel: row.channel,
    platform: row.platform ?? null,
    periodFrom: row.period_from,
    periodTo: row.period_to,
    reference: row.reference ?? null,
    totalFils: Number(row.total_fils),
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  };
}
