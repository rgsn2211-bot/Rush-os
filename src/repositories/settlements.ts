import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type { Settlement } from "@/types/money";

export interface InsertSettlementInput {
  channel: "card" | "benefitpay" | "delivery";
  platform?: string;
  periodLabel: string;
  expectedFils: number;
  accruedFeeFils?: number;
  note?: string;
  salesDate: string;
  grossFils?: number;
  sourceClosingId?: string;
  autoCreated?: boolean;
  createdBy: string;
}

export async function insertSettlement(
  db: SupabaseClient,
  input: InsertSettlementInput,
): Promise<Settlement> {
  const { data, error } = await db
    .from("settlements")
    .insert({
      channel: input.channel,
      platform: input.platform ?? null,
      period_label: input.periodLabel,
      expected_fils: input.expectedFils,
      accrued_fee_fils: input.accruedFeeFils ?? null,
      note: input.note ?? null,
      sales_date: input.salesDate,
      gross_fils: input.grossFils ?? null,
      source_closing_id: input.sourceClosingId ?? null,
      auto_created: input.autoCreated ?? false,
      created_by: input.createdBy,
    })
    .select("*")
    .single();

  if (error) throw error;
  return toSettlement(data);
}

/** Settlements created by a given closing (for reversal on void). */
export async function listSettlementsByClosing(
  db: SupabaseClient,
  closingId: string,
): Promise<Settlement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db.from("settlements").select("*").eq("source_closing_id", closingId),
    ),
  );
  return data.map(toSettlement);
}


export async function listSettlements(
  db: SupabaseClient,
): Promise<Settlement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlements")
        .select("*")
        .order("created_at", { ascending: false }),
    ),
  );
  return data.map(toSettlement);
}

/**
 * Auto-created (EOD) settlements whose sales date falls in
 * [fromInclusive, toExclusive), excluding voided. Their `accrued_fee_fils`
 * carry the delivery commission accrued per day — the accrual side of the P&L.
 */
export async function listAutoSettlementsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<Settlement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlements")
        .select("*")
        .eq("auto_created", true)
        .gte("sales_date", fromInclusive)
        .lt("sales_date", toExclusive)
        .neq("status", "voided"),
    ),
  );
  return data.map(toSettlement);
}

/**
 * Settlements whose SALES date is on or before `throughDate`, excluding
 * voided — the accrual side of a receivable balance as at that date.
 *
 * Sales date, not received date: a receivable exists from the day the sale was
 * made, whatever day the platform eventually pays.
 */
export async function listSettlementsThrough(
  db: SupabaseClient,
  throughDate: string,
): Promise<Settlement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlements")
        .select("*")
        .lte("sales_date", throughDate)
        .neq("status", "voided"),
    ),
  );
  return data.map(toSettlement);
}

/** Settlements whose sales date falls in [fromInclusive, toExclusive). */
export async function listSettlementsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<Settlement[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlements")
        .select("*")
        .gte("sales_date", fromInclusive)
        .lt("sales_date", toExclusive)
        .neq("status", "voided"),
    ),
  );
  return data.map(toSettlement);
}

export async function getSettlement(
  db: SupabaseClient,
  id: string,
): Promise<Settlement | null> {
  const { data, error } = await db
    .from("settlements")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toSettlement(data);
}

/**
 * Mark a settlement received.
 *
 * Writes `received_fee_fils` — what the platform actually kept — and leaves
 * `accrued_fee_fils` alone. The two used to be one column: confirming a receipt
 * overwrote the accrual, and since `expected_fils` is already net of commission
 * the overwritten value was normally 0, so confirming a payout erased a closed
 * month's commission expense and raised its profit after the fact.
 */
export async function confirmSettlementReceived(
  db: SupabaseClient,
  id: string,
  actualFils: number,
  receivedFeeFils: number | null,
  receivedOn: string,
): Promise<void> {
  const { error } = await db
    .from("settlements")
    .update({
      status: "received",
      actual_fils: actualFils,
      received_fee_fils: receivedFeeFils,
      received_on: receivedOn,
    })
    .eq("id", id);

  if (error) throw error;
}

export async function deleteSettlement(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("settlements").delete().eq("id", id);
  if (error) throw error;
}

/** Total expected from settlements still pending, in fils. */
export async function sumPendingSettlements(
  db: SupabaseClient,
): Promise<number> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db.from("settlements").select("expected_fils").eq("status", "pending"),
    ),
  );
  return data.reduce((sum, r) => sum + Number(r.expected_fils), 0);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toSettlement(row: any): Settlement {
  return {
    id: row.id,
    channel: row.channel,
    platform: row.platform,
    periodLabel: row.period_label,
    expectedFils: Number(row.expected_fils),
    accruedFeeFils:
      row.accrued_fee_fils === null ? null : Number(row.accrued_fee_fils),
    receivedFeeFils:
      row.received_fee_fils === null ? null : Number(row.received_fee_fils),
    actualFils: row.actual_fils === null ? null : Number(row.actual_fils),
    receivedOn: row.received_on,
    status: row.status,
    note: row.note,
    salesDate: row.sales_date,
    grossFils: row.gross_fils === null ? null : Number(row.gross_fils),
    sourceClosingId: row.source_closing_id ?? null,
    autoCreated: row.auto_created ?? false,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
