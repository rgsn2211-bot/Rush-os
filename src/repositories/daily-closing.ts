import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type {
  DailyClosing,
  DailyClosingWithSubmitter,
  DeliveryClosingLine,
} from "@/types/closing";

export interface InsertDailyClosingInput {
  reportDate: string;
  totalOrders: number;
  discountFils: number;
  cashSalesFils: number;
  cashOrders: number;
  cardSalesFils: number;
  cardOrders: number;
  benefitpaySalesFils: number;
  benefitpayOrders: number;
  deliverySalesFils: number;
  grossSalesFils: number;
  cashCountedFils: number | null;
  cashExpectedFils: number;
  cashVarianceFils: number | null;
  notes?: string;
  createdBy: string;
}

export async function insertDailyClosing(
  db: SupabaseClient,
  input: InsertDailyClosingInput,
): Promise<DailyClosing> {
  const { data, error } = await db
    .from("daily_closings")
    .insert({
      report_date: input.reportDate,
      total_orders: input.totalOrders,
      discount_fils: input.discountFils,
      cash_sales_fils: input.cashSalesFils,
      cash_orders: input.cashOrders,
      card_sales_fils: input.cardSalesFils,
      card_orders: input.cardOrders,
      benefitpay_sales_fils: input.benefitpaySalesFils,
      benefitpay_orders: input.benefitpayOrders,
      delivery_sales_fils: input.deliverySalesFils,
      gross_sales_fils: input.grossSalesFils,
      cash_counted_fils: input.cashCountedFils,
      cash_expected_fils: input.cashExpectedFils,
      cash_variance_fils: input.cashVarianceFils,
      notes: input.notes ?? null,
      created_by: input.createdBy,
      status: "needs_review",
    })
    .select("*")
    .single();

  if (error) throw error;
  return toDailyClosing(data);
}

export interface InsertDeliveryLineInput {
  platformId: string;
  salesFils: number;
  orders: number;
}

export async function insertDeliveryClosingLines(
  db: SupabaseClient,
  closingId: string,
  lines: InsertDeliveryLineInput[],
): Promise<void> {
  if (lines.length === 0) return;
  const { error } = await db.from("daily_closing_delivery_lines").insert(
    lines.map((l) => ({
      closing_id: closingId,
      platform_id: l.platformId,
      sales_fils: l.salesFils,
      orders: l.orders,
    })),
  );
  if (error) throw error;
}

/** Per-platform delivery lines for a closing, with platform names. */
export async function getDeliveryClosingLines(
  db: SupabaseClient,
  closingId: string,
): Promise<DeliveryClosingLine[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("daily_closing_delivery_lines")
        .select("platform_id, sales_fils, orders, delivery_platforms(name)")
        .eq("closing_id", closingId),
    ),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((row: any) => ({
    platformId: row.platform_id,
    platformName: row.delivery_platforms?.name ?? undefined,
    salesFils: Number(row.sales_fils),
    orders: Number(row.orders),
  }));
}

export async function listDailyClosings(
  db: SupabaseClient,
): Promise<DailyClosingWithSubmitter[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("daily_closings")
        .select("*")
        .neq("status", "voided")
        .order("report_date", { ascending: false }),
    ),
  );
  return withSubmitterNames(db, data.map(toDailyClosing));
}

/** Approved closings with report_date in [fromInclusive, toExclusive). */
export async function listApprovedClosingsBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<DailyClosing[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("daily_closings")
        .select("*")
        .eq("status", "approved")
        .gte("report_date", fromInclusive)
        .lt("report_date", toExclusive)
        .order("report_date"),
    ),
  );
  return data.map(toDailyClosing);
}

export interface DeliveryLineRow {
  closingId: string;
  platformId: string;
  salesFils: number;
  orders: number;
}

/** Delivery lines for a set of closings, without the platform-name join. */
export async function listDeliveryLinesForClosings(
  db: SupabaseClient,
  closingIds: string[],
): Promise<DeliveryLineRow[]> {
  if (closingIds.length === 0) return [];

  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("daily_closing_delivery_lines")
        .select("closing_id, platform_id, sales_fils, orders")
        .in("closing_id", closingIds),
    ),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((row: any) => ({
    closingId: row.closing_id,
    platformId: row.platform_id,
    salesFils: Number(row.sales_fils),
    orders: Number(row.orders),
  }));
}

export async function listPendingDailyClosings(
  db: SupabaseClient,
): Promise<DailyClosingWithSubmitter[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("daily_closings")
        .select("*")
        .eq("status", "needs_review")
        .order("report_date", { ascending: false }),
    ),
  );
  return withSubmitterNames(db, data.map(toDailyClosing));
}

/** The non-voided closing for a date, if one exists. */
export async function getDailyClosingByDate(
  db: SupabaseClient,
  reportDate: string,
): Promise<DailyClosing | null> {
  const { data, error } = await db
    .from("daily_closings")
    .select("*")
    .eq("report_date", reportDate)
    .neq("status", "voided")
    .maybeSingle();

  if (error) throw error;
  return data ? toDailyClosing(data) : null;
}

export async function getDailyClosing(
  db: SupabaseClient,
  id: string,
): Promise<DailyClosing | null> {
  const { data, error } = await db
    .from("daily_closings")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toDailyClosing(data);
}

export async function updateDailyClosingStatus(
  db: SupabaseClient,
  id: string,
  status: string,
  reviewedBy: string,
): Promise<void> {
  const { error } = await db
    .from("daily_closings")
    .update({
      status,
      reviewed_by: reviewedBy,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (error) throw error;
}

export interface UpdateDailyClosingInput {
  totalOrders: number;
  discountFils: number;
  cashSalesFils: number;
  cashOrders: number;
  cardSalesFils: number;
  cardOrders: number;
  benefitpaySalesFils: number;
  benefitpayOrders: number;
  deliverySalesFils: number;
  grossSalesFils: number;
  cashCountedFils: number | null;
  cashExpectedFils: number;
  cashVarianceFils: number | null;
  notes?: string;
}

/** Overwrite all figure columns of a closing (owner edit). Does not touch date/status. */
export async function updateDailyClosing(
  db: SupabaseClient,
  id: string,
  input: UpdateDailyClosingInput,
): Promise<DailyClosing> {
  const { data, error } = await db
    .from("daily_closings")
    .update({
      total_orders: input.totalOrders,
      discount_fils: input.discountFils,
      cash_sales_fils: input.cashSalesFils,
      cash_orders: input.cashOrders,
      card_sales_fils: input.cardSalesFils,
      card_orders: input.cardOrders,
      benefitpay_sales_fils: input.benefitpaySalesFils,
      benefitpay_orders: input.benefitpayOrders,
      delivery_sales_fils: input.deliverySalesFils,
      gross_sales_fils: input.grossSalesFils,
      cash_counted_fils: input.cashCountedFils,
      cash_expected_fils: input.cashExpectedFils,
      cash_variance_fils: input.cashVarianceFils,
      notes: input.notes ?? null,
    })
    .eq("id", id)
    .select("*")
    .single();

  if (error) throw error;
  return toDailyClosing(data);
}

/** Remove all delivery lines for a closing (edit replaces them). */
export async function deleteDeliveryClosingLines(
  db: SupabaseClient,
  closingId: string,
): Promise<void> {
  const { error } = await db
    .from("daily_closing_delivery_lines")
    .delete()
    .eq("closing_id", closingId);
  if (error) throw error;
}

/**
 * Report dates of all non-voided closings. Dates only (no financial figures),
 * so it is safe to expose to the worker closing page for disabling already-closed
 * days in the date picker.
 */
export async function listNonVoidedClosingDates(
  db: SupabaseClient,
): Promise<string[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db.from("daily_closings").select("report_date").neq("status", "voided"),
    ),
  );
  return (data ?? []).map((r) => r.report_date as string);
}

/** Overwrite the stored drawer reconciliation (expected + variance) for a closing. */
export async function updateDailyClosingReconciliation(
  db: SupabaseClient,
  id: string,
  cashExpectedFils: number,
  /** null when the till was not counted: no count, no variance. */
  cashVarianceFils: number | null,
): Promise<void> {
  const { error } = await db
    .from("daily_closings")
    .update({
      cash_expected_fils: cashExpectedFils,
      cash_variance_fils: cashVarianceFils,
    })
    .eq("id", id);

  if (error) throw error;
}

export async function deleteDailyClosing(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("daily_closings").delete().eq("id", id);
  if (error) throw error;
}

async function withSubmitterNames(
  db: SupabaseClient,
  rows: DailyClosing[],
): Promise<DailyClosingWithSubmitter[]> {
  const creatorIds = [
    ...new Set(rows.map((r) => r.createdBy).filter(Boolean)),
  ] as string[];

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

  return rows.map((r) => ({
    ...r,
    submitterName: (r.createdBy && nameMap.get(r.createdBy)) ?? null,
  }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toDailyClosing(row: any): DailyClosing {
  return {
    id: row.id,
    reportDate: row.report_date,
    totalOrders: Number(row.total_orders),
    discountFils: Number(row.discount_fils),
    cashSalesFils: Number(row.cash_sales_fils),
    cashOrders: Number(row.cash_orders ?? 0),
    cardSalesFils: Number(row.card_sales_fils),
    cardOrders: Number(row.card_orders ?? 0),
    benefitpaySalesFils: Number(row.benefitpay_sales_fils),
    benefitpayOrders: Number(row.benefitpay_orders ?? 0),
    deliverySalesFils: Number(row.delivery_sales_fils),
    grossSalesFils: Number(row.gross_sales_fils),
    // Number(null) is 0, which would put back the very confusion the schema
    // removed: a till that was never counted reading as counted-and-empty.
    cashCountedFils:
      row.cash_counted_fils === null ? null : Number(row.cash_counted_fils),
    cashExpectedFils: Number(row.cash_expected_fils),
    cashVarianceFils:
      row.cash_variance_fils === null ? null : Number(row.cash_variance_fils),
    notes: row.notes,
    status: row.status,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
