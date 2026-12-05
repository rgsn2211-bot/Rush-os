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

/**
 * `getSettlement` lived here, reading one accrued day by id. Its only callers
 * were `confirmSettlement` and `reconcileSettlements`, both deleted in B4-1 —
 * a day is now retired by allocating a receipt to it, and nothing needs to
 * fetch one on its own. Deleted rather than left exported: an unused read on a
 * table with an allocation invariant is an invitation to work around the
 * invariant.
 */

/**
 * `confirmSettlementReceived` lived here: it set a day to `received`, wrote
 * `actual_fils` and dated it, and was called only by `confirmSettlement` — a
 * service with no screen behind it. Retiring an accrual now happens one way, by
 * allocating a receipt to it (`settlement-allocations.ts`), because two ways to
 * record the same event is precisely how 560 of 561 days came to say `pending`
 * while the money was in the bank.
 */

/**
 * `deleteSettlement` was a bare row delete. A day confirmed through the old
 * path had posted a bank cash-in, and deleting the row left that money in the
 * bank with nothing to explain it. Deletion now goes through
 * `deleteSettlementAtomic` in `settlement-allocations.ts`, which reverses the
 * movement and refuses a day that money has been allocated to.
 */

/**
 * `sumPendingSettlements` lived here: the gross sum of every pending day's
 * expected amount. With receipts never retiring a day it counted all 5,558 BHD
 * ever accrued as still incoming, against a real receivable of about 725, and
 * the cash-flow projection only got a sensible answer by subtracting it again.
 * The receivable is now the sum of what is outstanding on each day — see
 * `getSettlementLedgers`.
 */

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
    retiredFils: Number(row.retired_fils ?? 0),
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
