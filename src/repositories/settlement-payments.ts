import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import { insertIdempotent } from "./idempotent";
import type { SettlementPayment } from "@/types/money";

export interface InsertSettlementPaymentInput {
  channel: "card" | "delivery" | "benefitpay";
  platform?: string | null;
  kind: "payout" | "commission";
  amountFils: number;
  receivedOn?: string | null;
  periodFrom?: string | null;
  periodTo?: string | null;
  feeType?: string | null;
  feeKind?: string | null;
  invoiceId?: string | null;
  note?: string | null;
  /** The bank's or platform's own reference for this payment. Advisory. */
  reference?: string | null;
  /**
   * One submission attempt. A repeat of the same key returns the payment the
   * first attempt created instead of recording a second one.
   */
  idempotencyKey?: string | null;
  createdBy: string;
}

export async function insertSettlementPayment(
  db: SupabaseClient,
  input: InsertSettlementPaymentInput,
): Promise<{ record: SettlementPayment; replayed: boolean }> {
  return insertIdempotent(
    db,
    "settlement_payments",
    {
      channel: input.channel,
      platform: input.platform ?? null,
      kind: input.kind,
      amount_fils: input.amountFils,
      received_on: input.receivedOn ?? null,
      period_from: input.periodFrom ?? null,
      period_to: input.periodTo ?? null,
      fee_type: input.feeType ?? null,
      fee_kind: input.feeKind ?? null,
      invoice_id: input.invoiceId ?? null,
      note: input.note ?? null,
      reference: input.reference ?? null,
      created_by: input.createdBy,
    },
    input.idempotencyKey,
    toSettlementPayment,
  );
}

// `listSettlementPayments` (every row, no date filter) was removed with B4-4.
// Its only caller was the settlement ledger, which now reads
// `listSettlementPaymentsThrough` for balances and the dated reads for flows.
// Leaving an undated read exported would leave a second way to build the same
// ledger — and the next caller to reach for it would get lifetime figures under
// a period heading, which is exactly the bug B4-4 fixes.

/**
 * Recorded commission entries whose invoice period OVERLAPS [fromInclusive,
 * toExclusive) — any part of it, not just its last day.
 *
 * The caller apportions each one by day (`apportionToPeriod`), so a fee
 * covering 25 Oct – 5 Nov is returned to both months and each takes its share.
 * The earlier version filtered on `period_to` alone, which handed the whole fee
 * to whichever month its end date fell in and none of it to the other.
 */
export async function listCommissionEntriesOverlapping(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<SettlementPayment[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlement_payments")
        .select("*")
        .eq("kind", "commission")
        .lt("period_from", toExclusive)
        .gte("period_to", fromInclusive),
    ),
  );
  return data.map(toSettlementPayment);
}

/**
 * Recorded payouts received in [fromInclusive, toExclusive).
 *
 * A payout is dated by the day the money arrived, so it needs no
 * apportionment: cash landed on one day or another.
 */
export async function listPayoutsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<SettlementPayment[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("settlement_payments")
        .select("*")
        .eq("kind", "payout")
        .gte("received_on", fromInclusive)
        .lt("received_on", toExclusive),
    ),
  );
  return data.map(toSettlementPayment);
}

/**
 * Every recorded entry dated on or before `throughDate`.
 *
 * This is the read behind a BALANCE rather than a flow. What a platform still
 * owes at the end of October is everything accrued by then less everything
 * received or kept by then — a question about a date, not a range. Commissions
 * are taken by the start of their period so a fee is never counted as settled
 * before it began.
 */
export async function listSettlementPaymentsThrough(
  db: SupabaseClient,
  throughDate: string,
): Promise<SettlementPayment[]> {
  const [payouts, commissions] = await Promise.all([
    fetchAllPaged<DbRow>(() =>
      orderedById(
        db
          .from("settlement_payments")
          .select("*")
          .eq("kind", "payout")
          .lte("received_on", throughDate),
      ),
    ),
    fetchAllPaged<DbRow>(() =>
      orderedById(
        db
          .from("settlement_payments")
          .select("*")
          .eq("kind", "commission")
          .lte("period_from", throughDate),
      ),
    ),
  ]);
  return [...payouts, ...commissions].map(toSettlementPayment);
}

export async function getSettlementPayment(
  db: SupabaseClient,
  id: string,
): Promise<SettlementPayment | null> {
  const { data, error } = await db
    .from("settlement_payments")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toSettlementPayment(data);
}

export async function deleteSettlementPayment(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("settlement_payments").delete().eq("id", id);
  if (error) throw error;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toSettlementPayment(row: any): SettlementPayment {
  return {
    id: row.id,
    channel: row.channel,
    platform: row.platform ?? null,
    kind: row.kind,
    amountFils: Number(row.amount_fils),
    receivedOn: row.received_on ?? null,
    periodFrom: row.period_from ?? null,
    periodTo: row.period_to ?? null,
    feeType: row.fee_type ?? null,
    feeKind: row.fee_kind ?? null,
    invoiceId: row.invoice_id ?? null,
    note: row.note ?? null,
    reference: row.reference ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
