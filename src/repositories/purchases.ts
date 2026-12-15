import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type {
  Purchase,
  PurchaseItem,
  PurchaseWithSubmitter,
  ReviewStatus,
} from "@/types/inventory";

export interface InsertPurchaseInput {
  supplierId: string | null;
  purchasedOn: string;
  isPaid: boolean;
  paidMethod?: "cash" | "bank" | null;
  paidOn?: string | null;
  dueDate: string | null;
  totalFils: number;
  createdBy: string;
  status?: ReviewStatus;
  receivedOn?: string | null;
  /**
   * The moment the goods physically arrived, where it was recorded. Null means
   * nobody recorded it — the honest state for every row that predates the
   * column, and never to be replaced with `now()` as a convenience.
   */
  effectiveAt?: string | null;
}

export interface InsertPurchaseItemInput {
  purchaseId: string;
  inventoryItemId: string;
  purchaseQty: number;
  baseQty: number;
  unitCostFils: number;
  lineTotalFils: number;
  expiryDate?: string | null;
}

export async function listPurchases(db: SupabaseClient): Promise<Purchase[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("*")
        .neq("status", "voided")
        .order("purchased_on", { ascending: false }),
    ),
  );
  return data.map(toPurchase);
}

/**
 * Purchases on a given date that take cash out of the register: either an
 * approved purchase paid by cash, or a worker cash purchase still awaiting
 * review (isPaid set, destined for the register on approval). Bank-paid and
 * unpaid supplier deliveries do NOT affect the drawer and are excluded.
 */
export async function listCashPurchasesForDate(
  db: SupabaseClient,
  date: string,
): Promise<Purchase[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("*")
        .eq("purchased_on", date)
        .neq("status", "voided"),
    ),
  );
  return data
    .map(toPurchase)
    .filter(
      (p) =>
        (p.status === "approved" && p.paidMethod === "cash") ||
        (p.status === "needs_review" && p.isPaid),
    );
}

export async function getPurchase(
  db: SupabaseClient,
  id: string,
): Promise<Purchase | null> {
  const { data, error } = await db
    .from("purchases")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toPurchase(data);
}

export async function getPurchaseItems(
  db: SupabaseClient,
  purchaseId: string,
): Promise<PurchaseItem[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchase_items")
        .select("*")
        .eq("purchase_id", purchaseId)
        .order("created_at"),
    ),
  );
  return data.map(toPurchaseItem);
}

export interface ExpiringStockRow {
  purchaseItemId: string;
  inventoryItemId: string;
  name: string;
  baseUnit: string;
  stockBaseQty: number;
  expiryDate: string;
}

/**
 * Received lots from APPROVED purchases whose expiry_date falls in [from, to],
 * limited to items that still have stock on hand. Used to build expiry alerts.
 * (Stock is pooled by weighted-average cost, so this flags items to check, not
 * an exact remaining-lot quantity.)
 */
export async function listExpiringStock(
  db: SupabaseClient,
  fromDate: string,
  toDate: string,
): Promise<ExpiringStockRow[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchase_items")
        .select(
          "id, inventory_item_id, expiry_date, purchases!inner(status), inventory_items!inner(name, base_unit, stock_base_qty)",
        )
        .not("expiry_date", "is", null)
        .gte("expiry_date", fromDate)
        .lte("expiry_date", toDate)
        .eq("purchases.status", "approved")
        .gt("inventory_items.stock_base_qty", 0)
        .order("expiry_date", { ascending: true }),
    ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((row: any) => ({
    purchaseItemId: row.id,
    inventoryItemId: row.inventory_item_id,
    name: row.inventory_items?.name ?? "Item",
    baseUnit: row.inventory_items?.base_unit ?? "",
    stockBaseQty: Number(row.inventory_items?.stock_base_qty ?? 0),
    expiryDate: row.expiry_date,
  }));
}

export async function insertPurchase(
  db: SupabaseClient,
  input: InsertPurchaseInput,
): Promise<Purchase> {
  const { data, error } = await db
    .from("purchases")
    .insert({
      supplier_id: input.supplierId,
      purchased_on: input.purchasedOn,
      is_paid: input.isPaid,
      ...(input.paidMethod !== undefined
        ? { paid_method: input.paidMethod }
        : {}),
      ...(input.paidOn !== undefined ? { paid_on: input.paidOn } : {}),
      due_date: input.dueDate,
      total_fils: input.totalFils,
      created_by: input.createdBy,
      ...(input.status ? { status: input.status } : {}),
      ...(input.receivedOn !== undefined
        ? { received_on: input.receivedOn }
        : {}),
      ...(input.effectiveAt !== undefined
        ? { effective_at: input.effectiveAt }
        : {}),
    })
    .select("*")
    .single();

  if (error) throw error;
  return toPurchase(data);
}

export async function insertPurchaseItems(
  db: SupabaseClient,
  items: InsertPurchaseItemInput[],
): Promise<PurchaseItem[]> {
  const rows = items.map((item) => ({
    purchase_id: item.purchaseId,
    inventory_item_id: item.inventoryItemId,
    purchase_qty: item.purchaseQty,
    base_qty: item.baseQty,
    unit_cost_fils: item.unitCostFils,
    line_total_fils: item.lineTotalFils,
    expiry_date: item.expiryDate ?? null,
  }));

  const { data, error } = await db
    .from("purchase_items")
    .insert(rows)
    .select("*");

  if (error) throw error;
  return data.map(toPurchaseItem);
}

/*
 * There is no deletePurchaseItems or updatePurchaseHeader here any more.
 *
 * Both existed only for the edit path, which now replaces the lines and the
 * header inside `update_purchase_with_effects` below. Leaving them exported
 * would leave a second, non-atomic way to do the same thing — the next caller
 * would reach for it and lose the transaction without noticing.
 */

/**
 * Edit a purchase and rebuild every effect it has, in one transaction.
 *
 * Replaces a sequence of up to seventeen separate writes for a three-line
 * purchase: un-land each old line (stock + cost history), delete the payment
 * movement, replace the lines, update the header, land each new line, re-post
 * the payment. The order is forced — the old effects must come off before the
 * new ones go on — so a failure in the middle left the goods on the shelf with
 * the books saying they were not, and the purchase unpaid-but-marked-paid.
 *
 * The resulting stock position is deliberately NOT passed in. A weighted-average
 * receipt is a signed delta, so the function reads each item's position under
 * its own row lock and adds to it; an app-side read-compute-write would be
 * overwritten by any POS import that landed in between.
 */
export async function updatePurchaseWithEffects(
  db: SupabaseClient,
  input: {
    purchaseId: string;
    supplierId: string | null;
    purchasedOn: string;
    isPaid: boolean;
    paidMethod: "cash" | "bank" | null;
    paidOn: string | null;
    dueDate: string | null;
    totalFils: number;
    lines: {
      inventoryItemId: string;
      purchaseQty: number;
      baseQty: number;
      unitCostFils: number;
      lineTotalFils: number;
      expiryDate: string | null;
    }[];
    /** Business date for the reversal and the replacement. See updatePurchase. */
    editedOn: string;
    actor: string;
    /**
     * Whether to write `effectiveAt` at all. False leaves a recorded arrival
     * time — or a historical unknown — exactly as it is, which is what an edit
     * to a supplier or a price must do.
     */
    setEffectiveAt: boolean;
    effectiveAt: string | null;
  },
): Promise<void> {
  const { error } = await db.rpc("update_purchase_with_effects", {
    p_purchase_id: input.purchaseId,
    p_supplier_id: input.supplierId,
    p_purchased_on: input.purchasedOn,
    p_is_paid: input.isPaid,
    p_paid_method: input.paidMethod,
    p_paid_on: input.paidOn,
    p_due_date: input.dueDate,
    p_total_fils: input.totalFils,
    p_lines: input.lines.map((l) => ({
      inventory_item_id: l.inventoryItemId,
      purchase_qty: l.purchaseQty,
      base_qty: l.baseQty,
      unit_cost_fils: l.unitCostFils,
      line_total_fils: l.lineTotalFils,
      expiry_date: l.expiryDate,
    })),
    p_edited_on: input.editedOn,
    p_actor: input.actor,
    p_set_effective_at: input.setEffectiveAt,
    p_effective_at: input.effectiveAt,
  });
  if (error) throw error;
}

export async function voidPurchase(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db
    .from("purchases")
    .update({ status: "voided" })
    .eq("id", id);

  if (error) throw error;
}

export async function approvePurchaseRecord(
  db: SupabaseClient,
  id: string,
  totalFils: number,
  receivedOn: string,
  /**
   * `effectiveAt` only when the caller has one to record. Omitted leaves any
   * existing value alone — approving a receipt is not the moment the goods
   * arrived, and stamping it here would overwrite a time the worker recorded
   * with the time the owner got round to it.
   */
  extra: { effectiveAt?: string | null } = {},
): Promise<void> {
  const { error } = await db
    .from("purchases")
    .update({
      status: "approved",
      total_fils: totalFils,
      received_on: receivedOn,
      ...(extra.effectiveAt != null
        ? { effective_at: extra.effectiveAt }
        : {}),
    })
    .eq("id", id);

  if (error) throw error;
}

/**
 * Move a purchase to a new lifecycle status (e.g. worker receipt
 * ordered -> needs_review). Optionally stamps received_on when it lands, and
 * the moment it arrived where the person recording it said so.
 *
 * Both are written only when a value is given: a status change is not evidence
 * about when anything physically happened, and overwriting either with "now"
 * is how a recorded fact turns into the time somebody pressed a button.
 */
export async function updatePurchaseStatus(
  db: SupabaseClient,
  id: string,
  status: ReviewStatus,
  arrival: { receivedOn?: string | null; effectiveAt?: string | null } = {},
): Promise<void> {
  const patch: Record<string, unknown> = { status };
  if (arrival.receivedOn != null) patch.received_on = arrival.receivedOn;
  if (arrival.effectiveAt != null) patch.effective_at = arrival.effectiveAt;
  const { error } = await db.from("purchases").update(patch).eq("id", id);
  if (error) throw error;
}

/** Mark an unpaid purchase as paid (closes the payable), stamping the pay date. */
export async function markPurchasePaid(
  db: SupabaseClient,
  id: string,
  paidMethod: "cash" | "bank",
  paidOn: string,
): Promise<void> {
  const { error } = await db
    .from("purchases")
    .update({ is_paid: true, paid_method: paidMethod, paid_on: paidOn })
    .eq("id", id);

  if (error) throw error;
}

/** Overwrite a purchase line's received quantity and (optional) cost/total. */
export async function updatePurchaseItemReceived(
  db: SupabaseClient,
  purchaseItemId: string,
  patch: {
    purchaseQty?: number;
    baseQty?: number;
    unitCostFils?: number;
    lineTotalFils?: number;
    expiryDate?: string | null;
  },
): Promise<void> {
  const update: Record<string, unknown> = {};
  if (patch.purchaseQty !== undefined) update.purchase_qty = patch.purchaseQty;
  if (patch.baseQty !== undefined) update.base_qty = patch.baseQty;
  if (patch.unitCostFils !== undefined)
    update.unit_cost_fils = patch.unitCostFils;
  if (patch.lineTotalFils !== undefined)
    update.line_total_fils = patch.lineTotalFils;
  if (patch.expiryDate !== undefined) update.expiry_date = patch.expiryDate;
  if (Object.keys(update).length === 0) return;

  const { error } = await db
    .from("purchase_items")
    .update(update)
    .eq("id", purchaseItemId);
  if (error) throw error;
}

export async function updatePurchaseItemCost(
  db: SupabaseClient,
  purchaseItemId: string,
  unitCostFils: number,
  lineTotalFils: number,
): Promise<void> {
  const { error } = await db
    .from("purchase_items")
    .update({
      unit_cost_fils: unitCostFils,
      line_total_fils: lineTotalFils,
    })
    .eq("id", purchaseItemId);

  if (error) throw error;
}

/**
 * `purchased_on` per purchase id — the day the goods actually arrived.
 *
 * Needed because a stock movement's stored `occurred_on` is not reliably its
 * business date: approval used to stamp the approval day, and 118 of 156
 * purchase rows in production carry a date up to 58 days late. Rather than
 * rewrite that history, the true date is resolved through here at read time.
 */
export async function getPurchaseReceiptDates(
  db: SupabaseClient,
  purchaseIds: string[],
): Promise<Map<string, string>> {
  if (purchaseIds.length === 0) return new Map();
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("id, purchased_on")
        .in("id", purchaseIds),
    ),
  );
  return new Map(
    data.map((r) => [String(r.id), String(r.purchased_on)]),
  );
}

/**
 * The business date AND the recorded arrival time of each receipt, in one read.
 *
 * Two facts, one round trip, because a count needs both and reading them
 * separately would be a second chance for them to disagree. `purchasedOn` is
 * the day the stock lands on — the only thing that decides WHICH day.
 * `effectiveAt` is the moment the goods arrived where somebody recorded it, and
 * is null for every row that predates migration 20260820 and for anything
 * entered without a time. It orders a delivery against a count dated the same
 * day and does nothing else.
 */
export interface PurchaseReceiptTiming {
  purchasedOn: string;
  effectiveAt: string | null;
}

export async function getPurchaseReceiptTiming(
  db: SupabaseClient,
  purchaseIds: string[],
): Promise<Map<string, PurchaseReceiptTiming>> {
  if (purchaseIds.length === 0) return new Map();
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("id, purchased_on, effective_at")
        .in("id", purchaseIds),
    ),
  );
  return new Map(
    data.map((r) => [
      String(r.id),
      {
        purchasedOn: String(r.purchased_on),
        /*
         * `== null` on purpose, so BOTH null and undefined become null.
         *
         * A column absent from the row is as much "no time recorded" as a NULL
         * in it, and `String(undefined)` would produce the literal text
         * "undefined" — which reads as truthy, survives into the staleness
         * guard's `id:date:time` term, and makes every approval fail against a
         * database that correctly computes `id:date:-`.
         */
        effectiveAt: r.effective_at == null ? null : String(r.effective_at),
      },
    ]),
  );
}

/**
 * Just enough of several purchases to name them on a screen, in one read.
 *
 * The count review page has to show the owner *which* deliveries are the
 * ambiguous ones — a purchase id tells them nothing, and reading each purchase
 * separately would be a round trip per delivery.
 */
export interface PurchaseSummary {
  id: string;
  supplierId: string | null;
  purchasedOn: string;
  status: string;
  totalFils: number;
  /**
   * The moment the goods arrived, where recorded. Null for every row that
   * predates migration 20260820 and anything entered without a time; the
   * review page says "time not recorded" rather than inventing one.
   */
  effectiveAt: string | null;
}

export async function listPurchaseSummaries(
  db: SupabaseClient,
  purchaseIds: string[],
): Promise<PurchaseSummary[]> {
  if (purchaseIds.length === 0) return [];
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("id, supplier_id, purchased_on, status, total_fils, effective_at")
        .in("id", purchaseIds),
    ),
  );
  return data.map((r) => ({
    id: String(r.id),
    supplierId: r.supplier_id ? String(r.supplier_id) : null,
    purchasedOn: String(r.purchased_on),
    status: String(r.status),
    totalFils: Number(r.total_fils ?? 0),
    // `== null` catches both a NULL column and a row that does not carry it.
    effectiveAt: r.effective_at == null ? null : String(r.effective_at),
  }));
}

/**
 * Receipt lines that are recorded but have not reached stock yet — the goods
 * are on the shelf while the purchase waits in Owner Review.
 *
 * A count taken in that window measures a shelf the ledger does not yet know
 * about, so these lines have to be part of the expected position or the count
 * books a phantom gain and the approval then adds the same goods again. That is
 * the owner's milk case exactly.
 */
export interface UnlandedReceiptLine {
  purchaseId: string;
  inventoryItemId: string;
  /** The day the goods arrived. */
  purchasedOn: string;
  baseQty: number;
}

export async function listUnlandedReceiptLines(
  db: SupabaseClient,
): Promise<UnlandedReceiptLine[]> {
  // Only `needs_review` holds stock back. An `ordered` purchase is an
  // expectation, not a delivery — nothing has arrived, so nothing is on the
  // shelf to count.
  const purchases = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("id, purchased_on")
        .eq("status", "needs_review"),
    ),
  );
  if (purchases.length === 0) return [];

  const dates = new Map(
    purchases.map((p) => [String(p.id), String(p.purchased_on)]),
  );
  const lines = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchase_items")
        .select("purchase_id, inventory_item_id, base_qty")
        .in("purchase_id", [...dates.keys()]),
    ),
  );

  return lines.map((l) => ({
    purchaseId: String(l.purchase_id),
    inventoryItemId: String(l.inventory_item_id),
    purchasedOn: dates.get(String(l.purchase_id)) as string,
    baseQty: Number(l.base_qty),
  }));
}

export async function listPendingPurchases(
  db: SupabaseClient,
): Promise<PurchaseWithSubmitter[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("purchases")
        .select("*")
        .eq("status", "needs_review")
        .order("created_at", { ascending: false }),
    ),
  );

  const purchases = data.map(toPurchase);
  const creatorIds = [
    ...new Set(purchases.map((p) => p.createdBy).filter(Boolean)),
  ] as string[];

  let nameMap = new Map<string, string>();
  if (creatorIds.length > 0) {
    const profiles = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db.from("profiles").select("id, display_name").in("id", creatorIds),
      ),
    );
    if (profiles) {
      nameMap = new Map(profiles.map((p) => [p.id, p.display_name]));
    }
  }

  return purchases.map((p) => ({
    ...p,
    submitterName: (p.createdBy && nameMap.get(p.createdBy)) ?? null,
  }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toPurchase(row: any): Purchase {
  return {
    id: row.id,
    supplierId: row.supplier_id,
    purchasedOn: row.purchased_on,
    isPaid: row.is_paid,
    paidMethod: row.paid_method ?? null,
    paidOn: row.paid_on ?? null,
    dueDate: row.due_date,
    totalFils: Number(row.total_fils),
    imagePath: row.image_path,
    status: row.status,
    receivedOn: row.received_on ?? null,
    // `== null` catches undefined too: a row selected without this column
    // would otherwise become the string "undefined" further downstream, which
    // is not nullish and so survives every `??` guard after it.
    effectiveAt: row.effective_at == null ? null : String(row.effective_at),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toPurchaseItem(row: any): PurchaseItem {
  return {
    id: row.id,
    purchaseId: row.purchase_id,
    inventoryItemId: row.inventory_item_id,
    purchaseQty: Number(row.purchase_qty),
    baseQty: Number(row.base_qty),
    unitCostFils: Number(row.unit_cost_fils),
    lineTotalFils: Number(row.line_total_fils),
    expiryDate: row.expiry_date ?? null,
    createdAt: row.created_at,
  };
}
