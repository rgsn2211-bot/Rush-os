import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllPaged, orderedById, type DbRow } from "./paged";
import type {
  InventoryCount,
  InventoryCountItem,
  InventoryCountItemWithDetails,
  InventoryCountSummary,
} from "@/types/inventory";

export interface InsertInventoryCountInput {
  notes?: string;
  /** Business date the shrinkage is reported on. */
  effectiveOn: string;
  /**
   * The moment the shelves were counted, where it was recorded. Distinct from
   * `counted_at` (when the row was submitted) on purpose: a count entered the
   * next morning for last night's close has two different honest answers.
   */
  effectiveAt?: string | null;
  createdBy: string;
}

export interface InsertInventoryCountItemInput {
  countId: string;
  inventoryItemId: string;
  expectedBaseQty: number;
  countedBaseQty: number;
  varianceBaseQty: number;
  /**
   * Carried across when an edit replaces a session's lines, so a line the owner
   * excluded from reports is not silently resurrected.
   */
  excludedAt?: string | null;
  excludedBy?: string | null;
  excludedKeptStock?: boolean | null;
}

export async function insertInventoryCount(
  db: SupabaseClient,
  input: InsertInventoryCountInput,
): Promise<InventoryCount> {
  const { data, error } = await db
    .from("inventory_counts")
    .insert({
      notes: input.notes ?? null,
      effective_on: input.effectiveOn,
      // Null where the submission recorded no moment. Never `now()`: the
      // column means "when the shelves were counted", and the time the row
      // happened to be written is already in `counted_at`.
      effective_at: input.effectiveAt ?? null,
      created_by: input.createdBy,
      status: "needs_review",
    })
    .select("*")
    .single();

  if (error) throw error;
  return toInventoryCount(data);
}

export async function insertInventoryCountItems(
  db: SupabaseClient,
  rows: InsertInventoryCountItemInput[],
): Promise<void> {
  if (rows.length === 0) return;
  const { error } = await db.from("inventory_count_items").insert(
    rows.map((r) => ({
      count_id: r.countId,
      inventory_item_id: r.inventoryItemId,
      expected_base_qty: r.expectedBaseQty,
      counted_base_qty: r.countedBaseQty,
      variance_base_qty: r.varianceBaseQty,
      excluded_at: r.excludedAt ?? null,
      excluded_by: r.excludedBy ?? null,
      excluded_kept_stock: r.excludedKeptStock ?? null,
    })),
  );
  if (error) throw error;
}

export async function getInventoryCount(
  db: SupabaseClient,
  id: string,
): Promise<InventoryCount | null> {
  const { data, error } = await db
    .from("inventory_counts")
    .select("*")
    .eq("id", id)
    .single();

  if (error && error.code === "PGRST116") return null;
  if (error) throw error;
  return toInventoryCount(data);
}

export async function getInventoryCountItems(
  db: SupabaseClient,
  countId: string,
): Promise<InventoryCountItem[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_count_items")
        .select("*")
        .eq("count_id", countId)
        .order("created_at", { ascending: true }),
    ),
  );
  return data.map(toInventoryCountItem);
}

/** Owner: all non-voided sessions, newest first, with summary numbers. */
export async function listInventoryCounts(
  db: SupabaseClient,
): Promise<InventoryCountSummary[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_counts")
        .select("*")
        .neq("status", "voided")
        .order("created_at", { ascending: false }),
    ),
  );
  return summarizeCounts(db, data.map(toInventoryCount));
}

/** Owner: pending sessions, newest first (for the Review Center). */
export async function listPendingInventoryCounts(
  db: SupabaseClient,
): Promise<InventoryCountSummary[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_counts")
        .select("*")
        .eq("status", "needs_review")
        .order("created_at", { ascending: false }),
    ),
  );
  return summarizeCounts(db, data.map(toInventoryCount));
}

/** A worker's own sessions (recent first), for the worker page. */
export async function listWorkerOwnCounts(
  db: SupabaseClient,
  userId: string,
): Promise<InventoryCount[]> {
  const { data, error } = await db
    .from("inventory_counts")
    .select("*")
    .eq("created_by", userId)
    .neq("status", "voided")
    .order("created_at", { ascending: false })
    .limit(10);

  if (error) throw error;
  return data.map(toInventoryCount);
}

export async function updateInventoryCountStatus(
  db: SupabaseClient,
  id: string,
  status: string,
  reviewedBy: string | null,
): Promise<void> {
  const { error } = await db
    .from("inventory_counts")
    .update({
      status,
      reviewed_by: reviewedBy,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (error) throw error;
}

/**
 * Mark a line excluded from reports, or clear the exclusion (pass nulls).
 * `keptStock` records whether the line's stock adjustment was left in place.
 */
export async function updateInventoryCountItemExclusion(
  db: SupabaseClient,
  lineId: string,
  input: {
    excludedAt: string | null;
    excludedBy: string | null;
    keptStock: boolean | null;
  },
): Promise<void> {
  const { error } = await db
    .from("inventory_count_items")
    .update({
      excluded_at: input.excludedAt,
      excluded_by: input.excludedBy,
      excluded_kept_stock: input.keptStock,
    })
    .eq("id", lineId);

  if (error) throw error;
}

export async function updateInventoryCountItemValue(
  db: SupabaseClient,
  itemId: string,
  valueFils: number,
): Promise<void> {
  const { error } = await db
    .from("inventory_count_items")
    .update({ value_fils: valueFils })
    .eq("id", itemId);

  if (error) throw error;
}

/** Owner edits to the session itself (its note and the date it reports on). */
export async function updateInventoryCountMeta(
  db: SupabaseClient,
  id: string,
  input: { notes?: string | null; effectiveOn?: string },
): Promise<void> {
  const updates: Record<string, unknown> = {};
  if (input.notes !== undefined) updates.notes = input.notes;
  if (input.effectiveOn !== undefined) updates.effective_on = input.effectiveOn;
  if (Object.keys(updates).length === 0) return;

  const { error } = await db
    .from("inventory_counts")
    .update(updates)
    .eq("id", id);

  if (error) throw error;
}


/**
 * Sessions whose business date falls in [fromInclusive, toExclusive), with
 * their lines attached — the source for the owner's count report. Filtering on
 * effective_on (not the approval timestamp) keeps it consistent with Losses.
 */
export async function listCountsWithLinesBetween(
  db: SupabaseClient,
  fromInclusive: string,
  toExclusive: string,
): Promise<{ count: InventoryCount; lines: InventoryCountItem[] }[]> {
  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_counts")
        .select("*")
        .neq("status", "voided")
        .gte("effective_on", fromInclusive)
        .lt("effective_on", toExclusive),
    ),
  );

  const counts = data.map(toInventoryCount);
  if (counts.length === 0) return [];

  const countIds = counts.map((c) => c.id);
  const lineRows = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db.from("inventory_count_items").select("*").in("count_id", countIds),
    ),
  );

  const byCount = new Map<string, InventoryCountItem[]>();
  for (const row of lineRows.map(toInventoryCountItem)) {
    const list = byCount.get(row.countId) ?? [];
    list.push(row);
    byCount.set(row.countId, list);
  }

  return counts.map((count) => ({
    count,
    lines: byCount.get(count.id) ?? [],
  }));
}

/**
 * Approved counts dated on or after `fromInclusive` that have a line for one of
 * `inventoryItemIds`, with those lines.
 *
 * For working out which counts a pending purchase or waste entry was folded
 * into: only an approved count has booked a variance, and only a count dated on
 * or after the record's own business date could have counted it.
 */
export async function listApprovedCountsTouchingItems(
  db: SupabaseClient,
  inventoryItemIds: string[],
  fromInclusive: string,
): Promise<{ count: InventoryCount; lines: InventoryCountItem[] }[]> {
  const itemIds = [...new Set(inventoryItemIds)];
  if (itemIds.length === 0) return [];

  const data = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_counts")
        .select("*")
        .eq("status", "approved")
        .gte("effective_on", fromInclusive),
    ),
  );
  const counts = data.map(toInventoryCount);
  if (counts.length === 0) return [];

  const lineRows = await fetchAllPaged<DbRow>(() =>
    orderedById(
      db
        .from("inventory_count_items")
        .select("*")
        .in(
          "count_id",
          counts.map((c) => c.id),
        )
        .in("inventory_item_id", itemIds),
    ),
  );

  const byCount = new Map<string, InventoryCountItem[]>();
  for (const row of lineRows.map(toInventoryCountItem)) {
    const list = byCount.get(row.countId) ?? [];
    list.push(row);
    byCount.set(row.countId, list);
  }

  // A count with no line for any of these items never measured them.
  return counts
    .filter((c) => byCount.has(c.id))
    .map((count) => ({ count, lines: byCount.get(count.id) ?? [] }));
}

export async function deleteInventoryCount(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const { error } = await db.from("inventory_counts").delete().eq("id", id);
  if (error) throw error;
}

/**
 * Attach item name/unit details to a set of count lines. Owner-only — relies on
 * owner RLS access to inventory_items. One batched lookup (mirrors enrichWasteLogs).
 */
export async function enrichInventoryCountItems(
  db: SupabaseClient,
  items: InventoryCountItem[],
): Promise<InventoryCountItemWithDetails[]> {
  const itemIds = [...new Set(items.map((i) => i.inventoryItemId))];

  const itemMap = new Map<
    string,
    { name: string; stockUnit: string; basePerStock: number }
  >();
  if (itemIds.length > 0) {
    const rows = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db
          .from("inventory_items")
          .select("id, name, stock_unit, base_per_stock")
          .in("id", itemIds),
      ),
    );
    if (rows) {
      for (const it of rows) {
        itemMap.set(it.id, {
          name: it.name,
          stockUnit: it.stock_unit,
          basePerStock: Number(it.base_per_stock),
        });
      }
    }
  }

  return items.map((line) => {
    const item = itemMap.get(line.inventoryItemId);
    return {
      ...line,
      itemName: item?.name ?? null,
      stockUnit: item?.stockUnit ?? null,
      basePerStock: item?.basePerStock ?? 1,
    };
  });
}

/**
 * Add per-session summary numbers (line count, net value change, submitter
 * name) for the owner list. Two batched lookups across all sessions.
 */
async function summarizeCounts(
  db: SupabaseClient,
  counts: InventoryCount[],
): Promise<InventoryCountSummary[]> {
  const countIds = counts.map((c) => c.id);
  const creatorIds = [
    ...new Set(counts.map((c) => c.createdBy).filter(Boolean)),
  ] as string[];

  const tally = new Map<string, { itemCount: number; netValueFils: number }>();
  if (countIds.length > 0) {
    const lines = await fetchAllPaged<DbRow>(() =>
      orderedById(
        db
          .from("inventory_count_items")
          .select("count_id, value_fils, excluded_at")
          .in("count_id", countIds),
      ),
    );
    if (lines) {
      for (const l of lines) {
        const t = tally.get(l.count_id) ?? { itemCount: 0, netValueFils: 0 };
        t.itemCount += 1;
        // An excluded line still counts as counted, but its variance was
        // deliberately taken out of the numbers.
        if (!l.excluded_at) t.netValueFils += Number(l.value_fils);
        tally.set(l.count_id, t);
      }
    }
  }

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

  return counts.map((c) => {
    const t = tally.get(c.id) ?? { itemCount: 0, netValueFils: 0 };
    return {
      ...c,
      submitterName: (c.createdBy && nameMap.get(c.createdBy)) ?? null,
      itemCount: t.itemCount,
      netValueFils: t.netValueFils,
    };
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toInventoryCount(row: any): InventoryCount {
  return {
    id: row.id,
    notes: row.notes,
    countedAt: row.counted_at,
    effectiveOn: row.effective_on ?? null,
    effectiveAt: row.effective_at ?? null,
    status: row.status,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toInventoryCountItem(row: any): InventoryCountItem {
  return {
    id: row.id,
    countId: row.count_id,
    inventoryItemId: row.inventory_item_id,
    expectedBaseQty: Number(row.expected_base_qty),
    countedBaseQty: Number(row.counted_base_qty),
    varianceBaseQty: Number(row.variance_base_qty),
    valueFils: Number(row.value_fils),
    excludedAt: row.excluded_at ?? null,
    excludedBy: row.excluded_by ?? null,
    excludedKeptStock:
      row.excluded_kept_stock === null || row.excluded_kept_stock === undefined
        ? null
        : Boolean(row.excluded_kept_stock),
    createdAt: row.created_at,
  };
}

/**
 * Apply a count reconciliation plan in one transaction.
 *
 * The plan is computed in `src/services/inventory-count.ts` — this passes it
 * through. `apply_count_approval` locks the count and every item the plan
 * touches, refuses a count that is not in `expectStatus` (so a retry or a
 * second concurrent approval cannot adjust the same stock twice), re-checks
 * that the position the plan was computed from has not moved, and only then
 * writes the shelf, the cost history, each line's value, the usage rows and the
 * status. A failure anywhere leaves nothing changed.
 */
/**
 * The inputs a count plan was computed from, as the staleness guard checks them.
 *
 * `countEffectiveAt` and `receiptOrder` are COUNT-scoped rather than
 * item-scoped: the moment the shelves were counted, and the owner's saved
 * answers about same-day deliveries. Both decide which deliveries the expected
 * position includes, and neither moves a single stock figure, so no amount of
 * per-item checking can notice them changing. `check_count_order_guard` reads
 * these two; `check_count_guard` reads the rest.
 */
export interface CountGuardInput {
  maxSeq: number;
  pendingPurchases: string[];
  pendingWaste: string[];
  receiptDates: string[];
  /** Epoch milliseconds as a string, or `-` where no time was recorded. */
  countEffectiveAt: string;
  /** `purchaseId:1` arrived after the count, `purchaseId:0` was on the shelf. */
  receiptOrder: string[];
}

/** The guard in the snake_case shape both SQL appliers read. */
function guardPayload(guard: CountGuardInput | null) {
  if (!guard) return null;
  return {
    max_seq: guard.maxSeq,
    pending_purchases: guard.pendingPurchases,
    pending_waste: guard.pendingWaste,
    receipt_dates: guard.receiptDates,
    count_effective_at: guard.countEffectiveAt,
    receipt_order: guard.receiptOrder,
  };
}

/**
 * One saved answer, in the shape the appliers store.
 *
 * `null` forgets the pair rather than answering it, which is how a judgement
 * is withdrawn once a recorded arrival time has overtaken it.
 */
export interface ReceiptOrderRow {
  purchase_id: string;
  arrived_after: boolean | null;
}

export async function applyCountApproval(
  db: SupabaseClient,
  input: {
    countId: string;
    reviewedBy: string | null;
    lines: CountPlanLineRow[];
    guard: CountGuardInput | null;
    expectStatus: string;
    setStatus: string;
    /** The ordering answers to store in the same transaction. */
    receiptOrder: ReceiptOrderRow[];
  },
): Promise<void> {
  const { error } = await db.rpc("apply_count_approval", {
    p_count_id: input.countId,
    p_reviewed_by: input.reviewedBy,
    p_lines: input.lines,
    p_guard: guardPayload(input.guard),
    p_expect_status: input.expectStatus,
    p_set_status: input.setStatus,
    p_receipt_order: input.receiptOrder,
  });
  if (error) throw error;
}

/** One plan line, in the snake_case shape the SQL function reads. */
export interface CountPlanLineRow {
  line_id: string;
  inventory_item_id: string;
  value_fils: number;
  writes_stock: boolean;
  qty_delta: number;
  value_delta: number;
  unit_cost_fils: number | null;
  occurred_on: string;
  qty_before: number;
  value_before: number;
  usage: {
    qty_base: number;
    cogs_fils: number;
    usage_class: string;
  } | null;
}

/**
 * Take an approved count's stock effect back out, in one transaction.
 *
 * Reads the count's own usage rows and adds back exactly what they say was
 * consumed, on the business date each was booked to, then deletes them.
 * Cost-history rows stay and the reversal is appended — that ledger is a
 * positional chain (see inventory-cost-history.ts).
 */
/**
 * One line of a count's replacement line set, as `apply_count_edit` reads it.
 *
 * The id is generated in the service rather than by the database, because the
 * plan applied in the same transaction addresses the lines by id — they have to
 * be known before the insert.
 */
export interface CountEditLineRow {
  id: string;
  inventory_item_id: string;
  expected_base_qty: number;
  counted_base_qty: number;
  variance_base_qty: number;
  excluded_at: string | null;
  excluded_by: string | null;
  excluded_kept_stock: boolean | null;
}

/**
 * Correct a count in ONE transaction: revert its stock effect, replace its
 * header and lines, and re-apply the plan.
 *
 * Reverting and re-applying used to be two round trips, which left a window
 * where a failure between them would strand an approved count with its stock
 * taken off and its ledger rows gone. All of it now happens inside
 * `apply_count_edit`, so a failure anywhere leaves the count, its lines and the
 * shelf exactly as they were.
 */
export async function applyCountEdit(
  db: SupabaseClient,
  input: {
    countId: string;
    reviewedBy: string | null;
    notes: string | null;
    effectiveOn: string | null;
    lines: CountEditLineRow[];
    plan: CountPlanLineRow[];
    guard: CountGuardInput | null;
    expectStatus: string;
    setStatus: string | null;
    revertFirst: boolean;
    /**
     * Whether to write `effectiveAt` at all. False leaves a recorded moment
     * exactly as it is, which is what an edit to the notes or a quantity must
     * do; true writes the value given, `null` included, so a wrong time can be
     * erased back to "never recorded" on purpose.
     */
    setEffectiveAt: boolean;
    effectiveAt: string | null;
    receiptOrder: ReceiptOrderRow[];
  },
): Promise<void> {
  const { error } = await db.rpc("apply_count_edit", {
    p_count_id: input.countId,
    p_reviewed_by: input.reviewedBy,
    p_notes: input.notes,
    p_effective_on: input.effectiveOn,
    p_set_effective_at: input.setEffectiveAt,
    p_effective_at: input.effectiveAt,
    p_lines: input.lines,
    p_plan: input.plan,
    p_guard: guardPayload(input.guard),
    p_expect_status: input.expectStatus,
    p_set_status: input.setStatus,
    p_revert_first: input.revertFirst,
    p_receipt_order: input.receiptOrder,
  });
  if (error) throw error;
}

export async function revertCountStockAtomic(
  db: SupabaseClient,
  countId: string,
): Promise<void> {
  const { error } = await db.rpc("revert_count_stock", {
    p_count_id: countId,
  });
  if (error) throw error;
}
