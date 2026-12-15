import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  InventoryCount,
  InventoryCountSummary,
  InventoryCountWithItems,
  InventoryItem,
} from "@/types/inventory";
import type {
  InventoryCountCreateInput,
  InventoryCountEditInput,
} from "@/lib/validators/inventory-count";
import {
  insertInventoryCount,
  insertInventoryCountItems,
  listInventoryCounts,
  listPendingInventoryCounts,
  listWorkerOwnCounts,
  getInventoryCount,
  getInventoryCountItems,
  updateInventoryCountStatus,
  updateInventoryCountItemExclusion,
  updateInventoryCountMeta,
  deleteInventoryCount,
  enrichInventoryCountItems,
  applyCountApproval,
  applyCountEdit,
  revertCountStockAtomic,
  type CountEditLineRow,
  type CountPlanLineRow,
  type ReceiptOrderRow,
} from "@/repositories/inventory-counts";
import {
  getInventoryItem,
  adjustStock,
  listInventoryItems,
} from "@/repositories/inventory-items";
import {
  listUsageBySource,
  deleteUsageBySource,
  deleteUsageRow,
} from "@/repositories/inventory-usage";
import { listInventoryItemsOps } from "@/repositories/worker-inventory";
import {
  stockToBaseQty,
  type StockState,
} from "@/lib/calculations/costing";
import {
  applyCountVariance,
  countFingerprint,
  type CountPreviewLine,
  type PendingMovement,
} from "@/lib/calculations/stock-position";
import { listPurchaseSummaries } from "@/repositories/purchases";
import { listSuppliers } from "@/repositories/suppliers";
import { buildCountPositions, type CountGuard } from "./count-position";
import type {
  SameDayOrderSource,
  SameDayResolution,
} from "@/lib/calculations/stock-position";
import { savedReceiptOrderFlags } from "@/repositories/count-receipt-order";
import { fallbackUnitCostFils } from "./inventory-costing";
import { todayInBahrain } from "@/lib/dates";
import { assertEffectiveAtMatches } from "@/lib/validators/effective-at";
import { randomUUID } from "crypto";

/**
 * Worker submits a physical stock count. Each line's quantity arrives in the
 * item's stock unit and is converted to base units here (workers read the
 * cost-free ops view, which carries the current on-hand we snapshot as the
 * "expected" amount). The session is created as needs_review; inventory is NOT
 * touched until the owner approves. Counting is blind, but we still snapshot the
 * expected on-hand server-side so the owner can review the variance.
 */
export async function submitCount(
  db: SupabaseClient,
  input: InventoryCountCreateInput,
  createdBy: string,
): Promise<InventoryCount> {
  const items = await listInventoryItemsOps(db);
  const itemMap = new Map(items.map((i) => [i.id, i]));

  const lines = input.items.map((line) => {
    const item = itemMap.get(line.inventoryItemId);
    if (!item) {
      throw new Error("Inventory item not found");
    }
    const expectedBaseQty = item.stockBaseQty;
    const countedBaseQty = stockToBaseQty(
      line.countedStockQty,
      item.basePerStock,
    );
    return {
      inventoryItemId: line.inventoryItemId,
      expectedBaseQty,
      countedBaseQty,
      varianceBaseQty: countedBaseQty - expectedBaseQty,
    };
  });

  const effectiveOn = input.effectiveOn ?? todayInBahrain();
  /*
   * Re-checked here and not only in the schema: `effectiveOn` is optional on
   * the way in and falls back to today, so the pair that actually gets stored
   * is only knowable once that fallback has been applied. A request carrying a
   * time but no date would otherwise skip the check entirely.
   */
  assertEffectiveAtMatches(input.effectiveAt, effectiveOn, "count");

  const count = await insertInventoryCount(db, {
    notes: input.notes,
    effectiveOn,
    effectiveAt: input.effectiveAt ?? null,
    createdBy,
  });

  await insertInventoryCountItems(
    db,
    lines.map((l) => ({ ...l, countId: count.id })),
  );

  return count;
}

export async function getAllCounts(
  db: SupabaseClient,
): Promise<InventoryCountSummary[]> {
  return listInventoryCounts(db);
}

export async function getPendingCounts(
  db: SupabaseClient,
): Promise<InventoryCountSummary[]> {
  return listPendingInventoryCounts(db);
}

export async function getWorkerOwnCounts(
  db: SupabaseClient,
  userId: string,
): Promise<InventoryCount[]> {
  return listWorkerOwnCounts(db, userId);
}

/** A session with its enriched lines and submitter, for the owner detail view. */
export async function getCountWithItems(
  db: SupabaseClient,
  id: string,
): Promise<InventoryCountWithItems | null> {
  const count = await getInventoryCount(db, id);
  if (!count) return null;

  const lines = await getInventoryCountItems(db, id);
  const items = await enrichInventoryCountItems(db, lines);

  let submitterName: string | null = null;
  if (count.createdBy) {
    const { data: profile } = await db
      .from("profiles")
      .select("display_name")
      .eq("id", count.createdBy)
      .single();
    submitterName = profile?.display_name ?? null;
  }

  return { ...count, items, submitterName };
}

export async function deleteOwnCount(
  db: SupabaseClient,
  id: string,
  userId: string,
): Promise<void> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");
  if (count.createdBy !== userId) {
    throw new Error("You can only delete your own counts");
  }
  if (count.status !== "needs_review") {
    throw new Error("Can only delete pending counts");
  }
  await deleteInventoryCount(db, id);
}

/**
 * What the owner may decide at the moment a count is reconciled.
 *
 * Both are deliberately per-approval rather than stored on the count: the
 * review page asks them every time reconciliation runs — approving or editing —
 * so an answer can never be silently lost or silently reused.
 */
export interface CountApprovalOptions {
  /**
   * Purchases the owner says arrived AFTER the shelf was counted.
   *
   * Only ever relevant for a delivery dated on the count's own day, where a
   * date alone cannot settle the order. Two things can settle it without
   * asking: a time recorded on both sides, or an answer the owner saved
   * earlier — see `resolveSameDayOrder`. This field is the answer travelling
   * with THIS request, which outranks both, so the preview's figures move as
   * the owner clicks.
   *
   * It is a list of the ids the owner is flagging, so an id's ABSENCE is not
   * an answer: it falls through to the saved decision, then the times, then
   * the default. `saveSameDayAnswer` is what records a full answer, including
   * the deliveries left alone.
   */
  receivedAfterCount?: readonly string[];
  /**
   * Record this request's `receivedAfterCount` against the count, so the owner
   * is never asked again and both re-run paths agree.
   *
   * Set by the approve and re-run paths; deliberately NOT set by `previewCount`,
   * which must stay free of writes — looking at a review page is not answering
   * its question.
   */
  saveSameDayAnswer?: boolean;
  /** Who is answering, for the audit trail on a saved decision. */
  answeredBy?: string;
  /**
   * The digest of the preview the owner actually looked at. When given, the
   * figures are recomputed and the approval is refused if anything moved.
   */
  fingerprint?: string;
  /**
   * Deliveries whose SAVED answer the owner is withdrawing, so the recorded
   * times decide instead.
   *
   * A saved answer outranks the times by design — it is what the owner decided
   * about two specific events — which is right until a real arrival time
   * exists for that delivery, at which point the judgement it replaced is no
   * longer the best evidence there is. This is the way back out.
   *
   * It is applied in BOTH directions at once: the plan is built as though the
   * answer were already gone, so the figures follow the times, and the same
   * transaction deletes the row. Computing the plan with the old answer and
   * deleting afterwards would book one thing and then make a later re-run book
   * another.
   */
  forgetSavedOrderFor?: readonly string[];
}

/**
 * Reconcile every line of a session against the position its OWN date held.
 *
 * Each line's variance is `counted − expected-as-at-the-count-date`, and that
 * variance is applied to stock as a delta. Movements that happened between the
 * count and its approval therefore survive untouched; only what the count
 * actually found missing (or found extra) is booked.
 *
 * This replaced an absolute set — on-hand was set to the counted quantity and
 * re-priced — which is BUG 1 in the audit: every sale, delivery and waste in
 * the approval gap was erased from the quantity and re-booked as shrinkage or
 * overage on top of the COGS it already carried. A four-day gap put 33 of 66
 * lines wrong in one November count.
 *
 * Ledger rows are dated by the count's `effectiveOn` business date, NOT the day
 * this runs, so a count of last month's shelves reports its shrinkage in last
 * month. That is unchanged.
 *
 * Shared by the approval path and the approved-count editor, which reverts
 * first and then calls this again.
 */
async function applyCountReconciliation(
  db: SupabaseClient,
  count: InventoryCount,
  expectStatus: "needs_review" | "approved",
  reviewedBy: string | null,
  options: CountApprovalOptions = {},
): Promise<void> {
  const lines = await getInventoryCountItems(db, count.id);
  const { plan, guard, sameDayOrder } = await buildCountPlan(
    db,
    count,
    lines,
    options,
  );

  /*
   * One call, whatever the plan holds.
   *
   * A count with nothing left to apply — every line excluded, or every item
   * since removed — still has to change status and still has to record the
   * ordering answers it was approved under. `apply_count_approval` handles an
   * empty plan itself, which also puts the empty case through the same status
   * gate as every other: approving it twice is now refused, where the old
   * early return quietly re-approved.
   */
  await applyCountApprovalAtomically(db, {
    countId: count.id,
    reviewedBy,
    lines: plan,
    guard,
    expectStatus,
    setStatus: "approved",
    receiptOrder: receiptOrderRows(sameDayOrder, options),
  });
}

/**
 * The owner's same-day answers, in the shape the appliers store, so they are
 * asked once and both re-run paths agree.
 *
 * These travel INTO the applier rather than being written after it returns.
 * Two statements meant two transactions: the stock adjustment could commit and
 * the answers then fail, leaving an approved count whose figures depend on an
 * answer that exists nowhere — and the next re-run would quietly fall back to
 * the derived or default ordering and book figures the owner never approved.
 *
 * Only what the owner ACTUALLY answered is saved. The review page sends the
 * effective answer for every same-day delivery it displayed — including the
 * ones it showed as already-on-the-shelf and the owner left alone, because
 * having looked at the panel and approved is itself an answer. Where the
 * request carried no answer at all (`receivedAfterCount` absent, which is every
 * path that never showed the panel) nothing is written, and the ordering goes
 * on being derived from the timestamps or falling to the default.
 *
 * That distinction is the point: a derived answer must stay derived, or
 * correcting a recorded time later would be silently outranked by a decision
 * the owner never made.
 */
function receiptOrderRows(
  sameDayOrder: readonly SameDayResolution[],
  options: CountApprovalOptions,
): ReceiptOrderRow[] {
  if (!options.saveSameDayAnswer) return [];

  const forgotten = new Set(options.forgetSavedOrderFor ?? []);
  const answering = options.receivedAfterCount !== undefined;
  // Nothing to say: no answer travelling with the request and nothing being
  // withdrawn. Writing here would invent an answer the owner never gave.
  if (!answering && forgotten.size === 0) return [];

  const answered = new Set(options.receivedAfterCount);
  const rows: ReceiptOrderRow[] = [];
  for (const r of sameDayOrder) {
    if (forgotten.has(r.purchaseId)) {
      /*
       * `null` forgets the pair. Not `false`: "I no longer claim to know" and
       * "it arrived before the count" are different statements, and recording
       * the second when the owner said the first would replace one judgement
       * with another they never made.
       */
      rows.push({ purchase_id: r.purchaseId, arrived_after: null });
    } else if (answering) {
      rows.push({
        purchase_id: r.purchaseId,
        arrived_after: answered.has(r.purchaseId),
      });
    }
  }
  /*
   * A withdrawal for a delivery that is no longer dated on this count's day
   * has no entry in `sameDayOrder` to hang off — the ordering question stopped
   * existing when the date moved. The row is still there and still claims an
   * answer, so it is cleared too rather than left to confuse the next reader.
   */
  for (const id of forgotten) {
    if (!sameDayOrder.some((r) => r.purchaseId === id)) {
      rows.push({ purchase_id: id, arrived_after: null });
    }
  }
  return rows;
}

/**
 * The saved answers, minus the ones being withdrawn.
 *
 * Kept as its own function so the plan and the write cannot disagree about
 * which answers are in force: both read from `forgetSavedOrderFor`.
 */
function withoutForgotten(
  saved: ReadonlyMap<string, boolean>,
  forget: readonly string[] | undefined,
): ReadonlyMap<string, boolean> {
  if (!forget || forget.length === 0) return saved;
  const out = new Map(saved);
  for (const id of forget) out.delete(id);
  return out;
}

/**
 * Work out, for a line set, what approving it would do: a signed quantity and
 * value delta per line, plus the guard describing the inputs the figures were
 * computed from.
 *
 * Pure of writes on purpose. The approval path passes the lines already stored;
 * the editor passes its *replacement* set, which does not exist in the database
 * yet — that is what lets revert, replace and re-apply be one transaction.
 *
 * `liveDeltaByItem` is for the editor: the plan has to be measured against the
 * shelf the revert will leave, but it has to be computed before the revert
 * happens. See `revertDeltaByItem`.
 */
/**
 * The position options every count path shares.
 *
 * All three callers need the same four things, and the one that is easy to
 * forget is `savedReceiptOrder`: omit it and a count silently reverts to
 * asking the owner a question they have already answered, which is the whole
 * defect this phase exists to remove. Keeping it in one place means a new
 * caller cannot get it wrong by omission.
 */
async function countPositionOptions(
  db: SupabaseClient,
  count: InventoryCount,
  options: CountApprovalOptions,
  liveDeltaByItem?: ReadonlyMap<string, StockState>,
) {
  return {
    excludeSourceId: count.id,
    receivedAfterCount: options.receivedAfterCount,
    countEffectiveAt: count.effectiveAt,
    savedReceiptOrder: withoutForgotten(
      await savedReceiptOrderFlags(db, count.id),
      options.forgetSavedOrderFor,
    ),
    liveDeltaByItem,
  };
}

async function buildCountPlan(
  db: SupabaseClient,
  count: InventoryCount,
  lines: PlannableLine[],
  options: CountApprovalOptions,
  liveDeltaByItem?: ReadonlyMap<string, StockState>,
): Promise<{
  plan: CountPlanLineRow[];
  guard: CountGuard;
  sameDayOrder: SameDayResolution[];
}> {
  // A line the owner excluded from reports stays excluded across edits —
  // re-running reconciliation must not resurrect it.
  const active = lines.filter((l) => !l.excludedAt);

  const effectiveOn = count.effectiveOn ?? todayInBahrain();
  const positions = await buildCountPositions(
    db,
    effectiveOn,
    active.map((l) => l.inventoryItemId),
    await countPositionOptions(db, count, options, liveDeltaByItem),
  );

  const plan: CountPlanLineRow[] = [];
  for (const line of active) {
    const position = positions.byItem.get(line.inventoryItemId);
    const item = positions.itemsById.get(line.inventoryItemId);
    // Item voided/removed since submission: skip its line, keep the rest.
    if (!position || !item) continue;
    plan.push(planCountLine(count, line, item, position.expectedBaseQty));
  }

  return {
    plan,
    guard: positions.guard,
    sameDayOrder: positions.sameDayOrder,
  };
}

/**
 * How much stock reverting a count would put back, per item.
 *
 * Mirrors `revert_count_stock` exactly: that function adds each of the count's
 * own usage rows back to the shelf, so the sum of `qtyBase` / `cogsFils` per
 * item IS the position change the revert will make. The raw stored cost is used,
 * not the restated one, because that is the figure the revert itself reads.
 *
 * It is a derivation, not a read of the real post-revert row — so
 * `apply_count_edit` re-checks every line's `qty_before` / `value_before`
 * against the locked row once the revert has actually happened. If this
 * prediction were ever wrong, the edit is refused rather than applied.
 */
async function revertDeltaByItem(
  db: SupabaseClient,
  countId: string,
): Promise<Map<string, StockState>> {
  const rows = await listUsageBySource(db, "count", countId);
  const byItem = new Map<string, StockState>();

  for (const row of rows) {
    const current = byItem.get(row.inventoryItemId) ?? {
      baseQty: 0,
      valueFils: 0,
    };
    byItem.set(row.inventoryItemId, {
      baseQty: current.baseQty + row.qtyBase,
      valueFils: current.valueFils + row.cogsFils,
    });
  }

  return byItem;
}

/**
 * Call the applier and turn the two refusals it can raise into errors the API
 * layer already knows how to answer.
 *
 * Both mean "do not retry this as-is": the figures were computed against a
 * position that has since moved, or the count has already been reviewed. The
 * remedy in each case is to reload the page, not to press approve again.
 */
async function applyCountApprovalAtomically(
  db: SupabaseClient,
  input: Parameters<typeof applyCountApproval>[1],
): Promise<void> {
  try {
    await applyCountApproval(db, input);
  } catch (error) {
    throw translateCountApplierError(error);
  }
}

/**
 * Turn an applier's refusal into the owner-facing error, or pass anything else
 * through untouched — a deadlock or a dropped connection must stay what it is.
 */
function translateCountApplierError(error: unknown): unknown {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);

  if (message.includes("COUNT_PREVIEW_STALE")) {
    return new Error(COUNT_PREVIEW_STALE);
  }
  if (message.includes("COUNT_NOT_PENDING")) {
    return new Error(COUNT_ALREADY_REVIEWED);
  }
  return error;
}

/**
 * The part of a count line a plan is computed from.
 *
 * Narrow on purpose: the editor plans against lines it has not written yet, so
 * only what the arithmetic actually reads can be required of them.
 */
type PlannableLine = {
  id: string;
  inventoryItemId: string;
  countedBaseQty: number;
  excludedAt: string | null;
};

/**
 * Reconcile ONE line against what the books say its shelf held on the count's
 * date: store the value change on the line, move stock by the variance, and
 * write the usage-ledger row.
 *
 * Shared by the whole-count reconciliation and by restoring a single excluded
 * line, so the two can never drift apart.
 */
function planCountLine(
  count: InventoryCount,
  line: PlannableLine,
  item: InventoryItem,
  expectedBaseQty: number,
  /**
   * Whether the variance still has to be applied to stock.
   *
   * False for exactly one case: restoring a line that was excluded with its
   * stock KEPT. There the count's correction was deliberately left on the shelf
   * and only its ledger rows were removed, so the shelf is already right and
   * moving it again would apply the same variance twice. The line and the
   * ledger rows are still written, which is the whole point of restoring —
   * the reports stop hiding the line.
   */
  applyToStock = true,
): CountPlanLineRow {
  const varianceBaseQty = line.countedBaseQty - expectedBaseQty;
  const occurredOn = count.effectiveOn ?? todayInBahrain();
  const live = {
    baseQty: item.stockBaseQty,
    valueFils: item.stockValueFils,
  };

  if (varianceBaseQty === 0) {
    // The count agreed with the books. Nothing moved, so nothing is written to
    // stock or to either ledger — a 68-item count that balances should not
    // leave 68 zero-delta rows behind. The line still records a zero so the
    // review page can say "agreed" rather than "—".
    return {
      line_id: line.id,
      inventory_item_id: item.id,
      value_fils: 0,
      writes_stock: false,
      qty_delta: 0,
      value_delta: 0,
      unit_cost_fils: null,
      occurred_on: occurredOn,
      qty_before: live.baseQty,
      value_before: live.valueFils,
      usage: null,
    };
  }

  /*
   * The variance is priced at the item's own cost and that price is held
   * CONSTANT across the adjustment.
   *
   * The old path re-valued the whole remaining position at the average — or at
   * `default_cost_fils` when the position was empty — so a count could change
   * what the stock that STAYED on the shelf was worth. That is how five items
   * ended up carrying an average above the highest price ever paid for them.
   * `fallbackUnitCostFils` is the same chain POS and waste consumption use
   * (live average -> last known average -> the owner's default cost), so a count
   * now values a missing litre exactly as a sold litre would be valued.
   */
  const unitCostFils = fallbackUnitCostFils(item);
  const { valueDeltaFils } = applyCountVariance(
    live,
    varianceBaseQty,
    unitCostFils,
  );

  /*
   * Expressed as a signed DELTA on quantity and value, not as the resulting
   * position. `apply_count_approval` adds it to the shelf under a row lock, so
   * a movement landing between this calculation and the write cannot be
   * overwritten wholesale — it is detected, and the whole plan is refused.
   *
   * `qty_before` / `value_before` travel with the line for exactly that check.
   * They matter most when a count writes a shelf to empty: the value delta is
   * then `-value_before` to the fil, and applying it to any other position
   * would leave a remainder behind.
   */
  return {
    line_id: line.id,
    inventory_item_id: item.id,
    value_fils: valueDeltaFils,
    writes_stock: applyToStock,
    qty_delta: varianceBaseQty,
    value_delta: valueDeltaFils,
    unit_cost_fils: unitCostFils,
    // The business date the count's shrinkage belongs to, shared with the
    // usage row. A count is a stock movement like any other, and its trace in
    // the cost history is what lets the position be rebuilt later — including
    // by this very function on the next count.
    occurred_on: occurredOn,
    qty_before: live.baseQty,
    value_before: live.valueFils,
    // Ledger convention, unchanged: shrinkage (stock lost) is positive
    // consumed qty and positive cost; an overage is negative (stock gained
    // back value).
    usage: {
      qty_base: -varianceBaseQty,
      cogs_fils: -valueDeltaFils,
      // Stock missing is shrinkage; stock found is an overage, which is not
      // consumption at all.
      usage_class: -valueDeltaFils >= 0 ? "shrinkage" : "overage",
    },
  };
}

/**
 * Undo an approved count's stock effects from its ledger rows and clear them.
 * The rows store the exact deltas applied at approval, so adding them back is
 * correct even if stock has moved (or gone negative) since.
 *
 * Shared by the void action and the approved-count editor.
 */
async function revertCountStock(
  db: SupabaseClient,
  countId: string,
): Promise<void> {
  /*
   * One transaction, in `revert_count_stock`. Reverting a 68-item count used to
   * be up to 137 separate writes — two per item for the shelf and its history
   * row, then the usage rows deleted at the end — so a failure part-way left
   * some items put back, the rest not, and every usage row still in place for
   * the reports to count.
   *
   * The reversal of a recorded movement needs no arithmetic: it is the movement
   * negated, on the business date it was booked to, so reverting a count booked
   * to last month takes it out of last month and not out of this one. Usage
   * rows go (reports must stop counting a reverted count); cost-history rows
   * stay and the reversal is appended — see inventory-cost-history.ts.
   */
  await revertCountStockAtomic(db, countId);
}

/**
 * What approving a count would do, before anything is written.
 *
 * The review page had no money on it at all: `valueCell` showed `—` until the
 * count was already approved, and there was no total anywhere. The owner was
 * approving a quantity variance with no idea what it would cost. This computes
 * the same figures, from the same functions, that the approval will book.
 *
 * It also carries a `fingerprint`. Between loading the page and pressing
 * approve, a delivery can land, waste can be approved or a POS file can be
 * imported — and every variance on the page moves. Passing the fingerprint back
 * to `reviewCount` makes a stale page refuse rather than book figures the owner
 * never saw.
 *
 * Read-only: nothing here writes.
 */
export interface CountPreview {
  countId: string;
  effectiveOn: string;
  lines: CountPreviewLine[];
  /** Net money the approval would book. Negative is a loss. */
  totalValueDeltaFils: number;
  countedItems: number;
  /**
   * Items that exist but are not on this count at all.
   *
   * A partial count is deliberate and supported, so these are listed rather
   * than treated as zero: an item nobody counted must not be adjusted, and the
   * owner needs to see the difference between "counted and empty" and "not
   * counted" before approving.
   */
  uncounted: { id: string; name: string; stockUnit: string }[];
  /**
   * Movements recorded for the count's date but not yet applied to stock, and
   * already folded into the expected quantities above.
   *
   * These are what explains a variance the owner cannot account for, which is
   * why they are named on the review page rather than left implicit.
   */
  pending: PendingMovementView[];
  /** Deliveries dated on the count's own day — the ambiguous ones. */
  sameDayReceipts: SameDayReceiptView[];
  fingerprint: string;
}

/** A pending movement with the names needed to put it on a screen. */
export interface PendingMovementView extends PendingMovement {
  itemName: string;
  stockUnit: string;
  basePerStock: number;
  href: string;
}

/**
 * A delivery dated on the count's own day.
 *
 * Stock movements carry a date, not a time, so whether the van came before or
 * after the shelf was counted cannot be derived from the data. The default is
 * that it was on the shelf; this is what the owner is shown so they can say
 * otherwise.
 */
export interface SameDayReceiptView {
  purchaseId: string;
  supplierName: string;
  purchasedOn: string;
  /** needs_review means it has not reached stock yet. */
  status: string;
  totalFils: number;
  href: string;
  /** The moment it arrived, where recorded. Null means nobody wrote it down. */
  effectiveAt: string | null;
  /** Whether the figures above leave its goods out of the counted shelf. */
  arrivedAfter: boolean;
  /**
   * Where that came from: `saved` (the owner answered before), `derived` (both
   * times were recorded and compared), `default` (nobody knows, so the
   * documented assumption applies).
   *
   * On the page because the three are different degrees of confidence, and
   * showing an assumption as though it were a judgement is how the owner ended
   * up being asked to remember a delivery time weeks after the fact.
   */
  orderSource: SameDayOrderSource;
}

export async function previewCount(
  db: SupabaseClient,
  id: string,
  options: CountApprovalOptions = {},
): Promise<CountPreview> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");

  const allLines = await getInventoryCountItems(db, id);
  const lines = allLines.filter((l) => !l.excludedAt);
  const items = await listInventoryItems(db);
  const itemMap = new Map(items.map((i) => [i.id, i]));

  const effectiveOn = count.effectiveOn ?? todayInBahrain();
  const positions = await buildCountPositions(
    db,
    effectiveOn,
    lines.map((l) => l.inventoryItemId),
    await countPositionOptions(db, count, options),
  );

  const previewLines: CountPreviewLine[] = [];
  const pending: PendingMovementView[] = [];
  for (const line of lines) {
    const item = itemMap.get(line.inventoryItemId);
    const position = positions.byItem.get(line.inventoryItemId);
    if (!item || !position) continue;

    const varianceBaseQty = line.countedBaseQty - position.expectedBaseQty;
    const unitCostFils = fallbackUnitCostFils(item);
    // The SAME function the approval uses, so the preview cannot drift from
    // what gets booked.
    const { valueDeltaFils } =
      varianceBaseQty === 0
        ? { valueDeltaFils: 0 }
        : applyCountVariance(
            { baseQty: item.stockBaseQty, valueFils: item.stockValueFils },
            varianceBaseQty,
            unitCostFils,
          );

    previewLines.push({
      inventoryItemId: item.id,
      itemName: item.name,
      stockUnit: item.stockUnit,
      basePerStock: item.basePerStock,
      expectedBaseQty: position.expectedBaseQty,
      countedBaseQty: line.countedBaseQty,
      varianceBaseQty,
      valueDeltaFils,
      unitCostFils,
    });
    for (const p of position.pending) {
      pending.push({
        ...p,
        itemName: item.name,
        stockUnit: item.stockUnit,
        basePerStock: item.basePerStock,
        href:
          p.kind === "purchase"
            ? `/owner/purchases/${p.sourceId}`
            : `/owner/waste/${p.sourceId}`,
      });
    }
  }

  // Largest money impact first: that is the order worth reviewing in.
  previewLines.sort(
    (a, b) => Math.abs(b.valueDeltaFils) - Math.abs(a.valueDeltaFils),
  );

  // Every item the count has a line for, excluded ones included: an excluded
  // line is still a counted item, not an uncounted one.
  const onCount = new Set(allLines.map((l) => l.inventoryItemId));

  // Name the ambiguous deliveries. Usually none, at most a handful, so these
  // two reads only happen when there is something to ask about.
  const sameDayReceipts: SameDayReceiptView[] = [];
  if (positions.sameDayPurchaseIds.length > 0) {
    const [summaries, suppliers] = await Promise.all([
      listPurchaseSummaries(db, positions.sameDayPurchaseIds),
      listSuppliers(db),
    ]);
    const supplierNames = new Map(suppliers.map((s) => [s.id, s.name]));
    const resolved = new Map(
      positions.sameDayOrder.map((r) => [r.purchaseId, r]),
    );
    for (const s of summaries) {
      const r = resolved.get(s.id);
      sameDayReceipts.push({
        purchaseId: s.id,
        supplierName:
          (s.supplierId && supplierNames.get(s.supplierId)) ?? "No supplier",
        purchasedOn: s.purchasedOn,
        status: s.status,
        totalFils: s.totalFils,
        href: `/owner/purchases/${s.id}`,
        effectiveAt: s.effectiveAt,
        arrivedAfter: r?.arrivedAfter ?? false,
        orderSource: r?.source ?? "default",
      });
    }
    sameDayReceipts.sort((a, b) =>
      a.supplierName.localeCompare(b.supplierName),
    );
  }

  return {
    countId: count.id,
    effectiveOn,
    lines: previewLines,
    totalValueDeltaFils: previewLines.reduce(
      (sum, l) => sum + l.valueDeltaFils,
      0,
    ),
    countedItems: previewLines.length,
    uncounted: items
      .filter((i) => !onCount.has(i.id))
      .map((i) => ({ id: i.id, name: i.name, stockUnit: i.stockUnit })),
    pending,
    sameDayReceipts,
    /*
     * The ordering is part of what the owner is looking at, so it belongs in
     * the digest: a delivery re-timed, or a saved answer changed, moves the
     * expected quantities without moving a single stored line. Without it here
     * the page could approve figures that have since changed underneath it.
     */
    fingerprint: countFingerprint(
      effectiveOn,
      previewLines,
      positions.sameDayOrder,
    ),
  };
}

/**
 * Owner reviews a count session. Approving books each line's variance against
 * the position its own date held; rejecting voids the session with no inventory
 * change.
 */
export async function reviewCount(
  db: SupabaseClient,
  id: string,
  action: "approve" | "reject",
  reviewedBy: string,
  options: CountApprovalOptions = {},
): Promise<void> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");
  if (count.status !== "needs_review") {
    throw new Error("Count is not pending review");
  }

  if (action === "reject") {
    await updateInventoryCountStatus(db, id, "voided", reviewedBy);
    return;
  }

  /*
   * Two checks, and both are needed.
   *
   * This one compares the figures against the fingerprint the owner's page
   * carried, so an approval of a page that has gone stale is refused before
   * anything is read for the plan. It cannot close the window on its own: it
   * runs over a different connection from the writes, and a POS import landing
   * between the two would be applied over silently.
   *
   * The second is inside `apply_count_approval`, which re-checks the same
   * inputs with the count and every item locked, and abandons the transaction
   * if they moved. That is the one that holds under concurrency.
   */
  await assertPreviewIsCurrent(db, id, options);
  await applyCountReconciliation(db, count, "needs_review", reviewedBy, {
    ...options,
    // Approving IS answering the same-day question, so the answer is kept and
    // the owner is not asked it again on a later re-run.
    saveSameDayAnswer: true,
    answeredBy: reviewedBy,
  });
}

/**
 * The refusal when the figures moved under the owner.
 *
 * Exported so the API layer can answer 409 rather than a generic 400 — the page
 * needs to tell a stale preview apart from a real failure, because the remedy
 * is different: reload the figures, not fix the input.
 */
export const COUNT_PREVIEW_STALE =
  "The expected quantities changed after this page was loaded — refresh the count and check the figures again before approving.";

/**
 * Raised when the applier finds the count is no longer in the status the
 * caller expected — someone else reviewed it, or the same approval arrived
 * twice. Distinct from a stale preview: the figures may have been fine, but the
 * count has already been dealt with, and applying the plan again would adjust
 * the same stock a second time.
 */
export const COUNT_ALREADY_REVIEWED =
  "This count has already been reviewed — reload the page to see where it stands.";

/**
 * Refuse to book figures the owner did not see.
 *
 * Checked before anything is written, so a refusal leaves the count exactly as
 * it was: still pending, nothing in either ledger. Callers that pass no
 * fingerprint (scripts, the historical re-run) are not gated.
 */
async function assertPreviewIsCurrent(
  db: SupabaseClient,
  id: string,
  options: CountApprovalOptions,
): Promise<void> {
  if (options.fingerprint === undefined) return;
  const fresh = await previewCount(db, id, options);
  if (fresh.fingerprint !== options.fingerprint) {
    throw new Error(COUNT_PREVIEW_STALE);
  }
}

/**
 * Replace a session's lines with the owner's corrected set. Items already on
 * the count keep their original `expected` snapshot (that is what the worker
 * actually found the shelf showing); an item the owner adds snapshots the live
 * on-hand instead.
 */
async function buildReplacementLines(
  db: SupabaseClient,
  countId: string,
  input: InventoryCountEditInput,
): Promise<{ rows: CountEditLineRow[]; planLines: PlannableLine[] }> {
  const [existing, items] = await Promise.all([
    getInventoryCountItems(db, countId),
    listInventoryItems(db),
  ]);

  const existingByItem = new Map(existing.map((l) => [l.inventoryItemId, l]));
  const itemMap = new Map(items.map((i) => [i.id, i]));

  const rows: CountEditLineRow[] = [];
  const planLines: PlannableLine[] = [];

  for (const line of input.items) {
    const item = itemMap.get(line.inventoryItemId);
    if (!item) throw new Error("Inventory item not found");

    const countedBaseQty = stockToBaseQty(
      line.countedStockQty,
      item.basePerStock,
    );
    const previous = existingByItem.get(line.inventoryItemId);
    const expectedBaseQty = previous?.expectedBaseQty ?? item.stockBaseQty;
    /*
     * The id is minted here, not by the database, because the plan applied in
     * the same transaction addresses lines by id — a line has to be nameable
     * before it is inserted. A line that survives the edit keeps the id it
     * already had, so anything holding a reference to it still resolves.
     */
    const id = previous?.id ?? randomUUID();
    // An exclusion the owner already made survives the edit — otherwise
    // correcting one line would quietly pull another back into the reports.
    const excludedAt = previous?.excludedAt ?? null;

    rows.push({
      id,
      inventory_item_id: line.inventoryItemId,
      expected_base_qty: expectedBaseQty,
      counted_base_qty: countedBaseQty,
      variance_base_qty: countedBaseQty - expectedBaseQty,
      excluded_at: excludedAt,
      excluded_by: previous?.excludedBy ?? null,
      excluded_kept_stock: previous?.excludedKeptStock ?? null,
    });

    planLines.push({
      id,
      inventoryItemId: line.inventoryItemId,
      countedBaseQty,
      excludedAt,
    });
  }

  return { rows, planLines };
}

/**
 * Owner corrects a count. Nothing here is destructive to the record — the
 * session keeps its identity, submitter and status.
 *
 * - Pending: only the stored numbers change; stock is untouched until approval.
 * - Approved: the count's stock effects are reverted from its ledger rows, the
 *   lines are replaced, and the reconciliation is re-applied — now against the
 *   position the count's own date held, so an edit lands on the corrected
 *   variance without disturbing anything that moved since. Changing only
 *   `effectiveOn` re-dates the ledger rows AND re-measures against the new
 *   date's position through the same path, so a loss booked to the wrong month
 *   can be moved after the fact and comes out right for that month.
 *
 * ALL OF IT IS ONE TRANSACTION. The revert, the header, the line set and the
 * re-apply go to the database as a single `apply_count_edit` call, so a failure
 * part-way cannot leave a count marked approved with its stock taken off and
 * its ledger rows gone. The plan is therefore computed up front, against the
 * shelf the revert *will* leave rather than the one it currently shows, and the
 * applier re-checks that prediction under row locks before writing anything.
 *
 * `options.receivedAfterCount` is asked again here rather than remembered from
 * the original approval: the same-day question is a judgement about one
 * delivery, and silently reusing a stale answer would be worse than asking.
 */
export async function editCount(
  db: SupabaseClient,
  id: string,
  input: InventoryCountEditInput,
  reviewedBy: string,
  options: CountApprovalOptions = {},
): Promise<void> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");
  if (count.status !== "needs_review" && count.status !== "approved") {
    throw new Error("Only pending or approved counts can be edited");
  }
  const wasApproved = count.status === "approved";

  /*
   * The header is written in one statement, so the fields the owner did NOT
   * send are resolved to what the count already holds. Note the difference
   * between absent and null: omitting `notes` keeps them, sending null clears
   * them.
   */
  const notes = input.notes !== undefined ? input.notes : count.notes;
  const effectiveOn =
    input.effectiveOn !== undefined ? input.effectiveOn : count.effectiveOn;

  /*
   * The pair as it will be stored: an edit that changes only the date must
   * still agree with a time recorded earlier, and one that changes only the
   * time must still agree with the stored date.
   */
  assertEffectiveAtMatches(
    input.effectiveAt !== undefined ? input.effectiveAt : count.effectiveAt,
    effectiveOn,
    "count",
  );

  const { rows, planLines } = await buildReplacementLines(db, id, input);

  /*
   * An approved count has a stock effect to redo. The plan is measured against
   * the position the revert will leave — the count's own usage rows added back
   * — and against the corrected business date, so re-dating a count re-measures
   * it for the month it moves to.
   */
  const { plan, guard, sameDayOrder } = wasApproved
    ? await buildCountPlan(
        db,
        { ...count, effectiveOn },
        planLines,
        options,
        await revertDeltaByItem(db, id),
      )
    : { plan: [], guard: null, sameDayOrder: [] };

  await applyCountEditAtomically(db, {
    countId: id,
    // A pending count is not being reviewed, only corrected: its status and
    // reviewer are left alone.
    reviewedBy: wasApproved ? reviewedBy : null,
    notes: notes ?? null,
    effectiveOn: effectiveOn ?? null,
    lines: rows,
    plan,
    guard,
    expectStatus: wasApproved ? "approved" : "needs_review",
    setStatus: wasApproved ? "approved" : null,
    revertFirst: wasApproved,
    /*
     * `undefined` means the edit said nothing about the time, and a count
     * recorded before this field existed must keep its honest "never recorded"
     * rather than silently acquiring the moment someone corrected a note. An
     * explicit `null` is the owner erasing a time they know to be wrong.
     */
    setEffectiveAt: input.effectiveAt !== undefined,
    effectiveAt: input.effectiveAt ?? null,
    receiptOrder: receiptOrderRows(sameDayOrder, options),
  });
}

/**
 * Call the edit applier, turning its two refusals into the errors the API layer
 * already answers — same mapping as the approval path, same reason: both mean
 * the figures no longer describe the shelf, so reload rather than retry.
 */
async function applyCountEditAtomically(
  db: SupabaseClient,
  input: Parameters<typeof applyCountEdit>[1],
): Promise<void> {
  try {
    await applyCountEdit(db, input);
  } catch (error) {
    throw translateCountApplierError(error);
  }
}

/**
 * Re-run an approved count against the books as they stand NOW, keeping every
 * counted number exactly as the worker submitted it.
 *
 * This is the remedy when something the count's expected position folded in has
 * since changed — a pending delivery rejected, a pending waste entry re-sized.
 * The counted quantities are still the physical truth; the position they were
 * measured against is not. Re-running re-measures them and moves the shelf to
 * where the count says it should be. See `src/services/count-impact.ts`, which
 * is what spots that the re-run is needed.
 *
 * Deliberately NOT a second reconciliation path: it reverts and re-applies
 * through the same plan builder, the same applier and the same single
 * transaction as `editCount`. The one difference is that it restates nothing —
 * `editCount` speaks in stock units because a human types them, and a machine
 * re-run has no business pushing a stored base quantity through that
 * conversion and back.
 */
export async function reconcileCount(
  db: SupabaseClient,
  id: string,
  reviewedBy: string,
  options: CountApprovalOptions = {},
): Promise<void> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");
  if (count.status !== "approved") {
    throw new Error("Only an approved count can be re-run");
  }

  const lines = await getInventoryCountItems(db, id);
  const { plan, guard, sameDayOrder } = await buildCountPlan(
    db,
    count,
    lines,
    options,
    await revertDeltaByItem(db, id),
  );

  await applyCountEditAtomically(db, {
    countId: id,
    reviewedBy,
    notes: count.notes,
    effectiveOn: count.effectiveOn,
    // The same line set, unchanged — ids included, so an exclusion the owner
    // made stays attached to the line it was made on.
    lines: lines.map((line) => ({
      id: line.id,
      inventory_item_id: line.inventoryItemId,
      expected_base_qty: line.expectedBaseQty,
      counted_base_qty: line.countedBaseQty,
      variance_base_qty: line.varianceBaseQty,
      excluded_at: line.excludedAt,
      excluded_by: line.excludedBy,
      excluded_kept_stock: line.excludedKeptStock,
    })),
    plan,
    guard,
    expectStatus: "approved",
    setStatus: "approved",
    revertFirst: true,
    // A re-run restates no number the owner entered, and the moment the
    // shelves were counted is one of those.
    setEffectiveAt: false,
    effectiveAt: null,
    /*
     * The answer this re-run used, stored with the figures it produced, for
     * the same reason the approval does it.
     *
     * This is also what makes the two re-run entry points agree. The warning
     * panel's button sends no same-day answer at all, and used to therefore
     * silently re-run under the default while the count page's button honoured
     * the owner's toggles — the same count, two sets of figures. Now the answer
     * lives in the database, so a request that carries none reads back the one
     * already saved instead of falling to the default.
     */
    receiptOrder: receiptOrderRows(sameDayOrder, {
      ...options,
      saveSameDayAnswer: true,
      answeredBy: reviewedBy,
    }),
  });
}

/**
 * Owner removes a count RECORD while keeping the stock where the count put it.
 * This is for the owner's "use the count to fix stock, then clean up" flow:
 * the count's usage rows are deleted (so variance/loss reports no longer
 * include it) and the count is marked `voided`, keeping the record and its
 * lines. The stock adjustment it made is intentionally NOT reversed.
 *
 * A SOFT delete deliberately: `inventory_count_items.count_id` cascades, so
 * deleting the row would take every line with it — the audit trail the owner is
 * told is kept. Refused on anything but an approved count, because a pending
 * one has changed no stock and should be rejected instead.
 */
export async function deleteCountAsOwner(
  db: SupabaseClient,
  id: string,
  reviewedBy: string,
): Promise<void> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");

  // Only a count that actually moved stock can be "removed while keeping the
  // stock" — there is nothing to keep otherwise, and this used to be callable
  // on a pending count, hard-deleting a submission the worker had made and the
  // owner had not yet looked at. Rejecting one keeps the record instead.
  if (count.status !== "approved") {
    throw new Error(
      count.status === "needs_review"
        ? "This count has not been approved, so it has not changed any stock. Reject it instead — that keeps the record."
        : "Only an approved count can have its record removed.",
    );
  }

  // Reports stop counting it: the usage rows are what Losses, Profit and the
  // count report read. The cost-history rows stay — that ledger is a positional
  // chain and the stock change is deliberately being kept (see
  // inventory-cost-history.ts).
  await deleteUsageBySource(db, "count", id);

  // Soft delete. The record and its lines are kept, so an accidental click
  // cannot destroy what the worker counted, and the note says plainly that the
  // stock change was left in place — which is what distinguishes this from a
  // void, where the stock went back.
  const marker = `Record removed by the owner on ${todayInBahrain()}; its stock adjustment was deliberately kept.`;
  await updateInventoryCountMeta(db, id, {
    notes: count.notes ? `${count.notes}\n${marker}` : marker,
  });
  await updateInventoryCountStatus(db, id, "voided", reviewedBy);
}

/**
 * Owner voids an APPROVED count that was a genuine mis-entry, reversing its
 * stock effects. Each item's stock/value delta is reversed from the count's
 * usage-ledger rows (the exact deltas applied at approval — additive, so
 * correct even if stock has moved since). The record is kept as voided.
 */
export async function voidApprovedCount(
  db: SupabaseClient,
  id: string,
  reviewedBy: string,
): Promise<void> {
  const count = await getInventoryCount(db, id);
  if (!count) throw new Error("Count not found");
  if (count.status !== "approved") {
    throw new Error("Only approved counts can be voided");
  }

  await revertCountStock(db, id);
  await updateInventoryCountStatus(db, id, "voided", reviewedBy);
}

/**
 * Owner takes ONE line of an approved count out of the reports, leaving every
 * other line's reconciliation alone.
 *
 * The case this exists for: a count "finds" stock, which books a gain — but the
 * stock was paid for in an earlier period, so that gain is fake. Excluding the
 * line deletes its usage-ledger rows, so Losses, Profit and the usage mix all
 * stop counting it; the line itself is kept and marked so the override stays
 * visible and can be undone.
 *
 * `revertStock` decides what happens to the stock the line moved:
 *  - false — keep it. The shelf really does hold that amount; only the phantom
 *    gain or loss goes away. Note that with no ledger rows left, a later
 *    whole-count "void & revert stock" will NOT undo this line's stock change.
 *  - true — put it back. Reversed additively from the ledger rows, so it is
 *    correct even if stock has moved (or gone negative) since approval.
 */
export async function excludeCountLine(
  db: SupabaseClient,
  countId: string,
  inventoryItemId: string,
  options: { revertStock: boolean },
  excludedBy: string,
): Promise<void> {
  const count = await getInventoryCount(db, countId);
  if (!count) throw new Error("Count not found");
  if (count.status !== "approved") {
    throw new Error(
      "Only lines of an approved count can be excluded — edit a pending count instead",
    );
  }

  const lines = await getInventoryCountItems(db, countId);
  const line = lines.find((l) => l.inventoryItemId === inventoryItemId);
  if (!line) throw new Error("That item is not on this count");
  if (line.excludedAt) throw new Error("That line is already excluded");

  const rows = (await listUsageBySource(db, "count", countId)).filter(
    (r) => r.inventoryItemId === inventoryItemId,
  );

  if (options.revertStock) {
    for (const row of rows) {
      const item = await getInventoryItem(db, row.inventoryItemId);
      if (!item) continue;
      await adjustStock(
        db,
        item.id,
        item.stockBaseQty + row.qtyBase,
        item.stockValueFils + row.cogsFils,
        {
          sourceType: "count",
          sourceId: countId,
          occurredOn: row.occurredOn,
          qtyBefore: item.stockBaseQty,
          valueBeforeFils: item.stockValueFils,
          note: "count line excluded, stock reverted",
        },
      );
    }
  }

  for (const row of rows) {
    await deleteUsageRow(db, row.id);
  }

  await updateInventoryCountItemExclusion(db, line.id, {
    excludedAt: new Date().toISOString(),
    excludedBy,
    keptStock: !options.revertStock,
  });
}

/**
 * Owner puts an excluded line back. The line is reconciled again from scratch
 * against the position its count's date held, so its variance reappears in the
 * reports at the figure the count actually found.
 */
export async function restoreCountLine(
  db: SupabaseClient,
  countId: string,
  inventoryItemId: string,
  options: CountApprovalOptions = {},
): Promise<void> {
  const count = await getInventoryCount(db, countId);
  if (!count) throw new Error("Count not found");
  if (count.status !== "approved") {
    throw new Error("Only lines of an approved count can be restored");
  }

  const lines = await getInventoryCountItems(db, countId);
  const line = lines.find((l) => l.inventoryItemId === inventoryItemId);
  if (!line) throw new Error("That item is not on this count");
  if (!line.excludedAt) throw new Error("That line is not excluded");

  // Read before the flags are cleared: how the line was excluded decides
  // whether its variance still has to be applied to the shelf.
  const stockWasKept = line.excludedKeptStock === true;

  await updateInventoryCountItemExclusion(db, line.id, {
    excludedAt: null,
    excludedBy: null,
    keptStock: null,
  });

  const effectiveOn = count.effectiveOn ?? todayInBahrain();
  const positions = await buildCountPositions(
    db,
    effectiveOn,
    [inventoryItemId],
    await countPositionOptions(db, count, options),
  );
  const position = positions.byItem.get(inventoryItemId);
  if (!position) throw new Error("That item no longer exists");

  const item = positions.itemsById.get(inventoryItemId);
  if (!item) throw new Error("That item no longer exists");

  await applyCountApprovalAtomically(db, {
    countId,
    reviewedBy: count.reviewedBy,
    lines: [
      planCountLine(count, line, item, position.expectedBaseQty, !stockWasKept),
    ],
    guard: positions.guard,
    // Restoring happens on a count that is already approved and leaves it that
    // way; the lock and the guard still apply.
    expectStatus: "approved",
    setStatus: "approved",
    /*
     * Empty, and deliberately so: putting an excluded line back is not an
     * answer about when a delivery arrived. An empty array is a no-op in
     * `save_count_receipt_order`, never a clear, so answers the owner gave at
     * approval survive a line being restored.
     */
    receiptOrder: [],
  });
}
