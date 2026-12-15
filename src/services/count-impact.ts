import type { SupabaseClient } from "@supabase/supabase-js";
import type { InventoryItem } from "@/types/inventory";
import {
  getInventoryCount,
  listApprovedCountsTouchingItems,
} from "@/repositories/inventory-counts";
import {
  listCountsDecidedForPurchase,
  savedReceiptOrderFlags,
} from "@/repositories/count-receipt-order";
import { getPurchase, getPurchaseItems } from "@/repositories/purchases";
import { getWasteLog } from "@/repositories/waste";
import { listInventoryItems } from "@/repositories/inventory-items";
import { fallbackUnitCostFils } from "./inventory-costing";

/**
 * Which approved counts a pending purchase or waste entry is holding up, and
 * what changing it would do to them.
 *
 * ---------------------------------------------------------------------------
 * The hazard this exists for
 * ---------------------------------------------------------------------------
 *
 * A count is measured against the position its own business date held, and that
 * position includes work the books have recorded but not yet applied: a
 * delivery the worker entered that the owner has not approved, waste logged but
 * not reviewed. That is deliberate and it is what makes approval order
 * irrelevant — the goods are on the shelf, the worker counted them, so the
 * count agrees with the books and writes nothing, and the delivery lands them
 * once when it is approved.
 *
 * But it ties the count to that pending record. Change the record afterwards
 * and the count's variance was measured against a position that never
 * happened:
 *
 *   10 L on the books, a 12 L delivery still pending, the worker counts 21 L.
 *   Expected 22 L, so the count books a 1 L shortage and leaves the shelf at
 *   9 L — because the delivery is about to add 12. Approve the delivery and
 *   the shelf reads 21 L, exactly what was counted.
 *
 *   Reject the delivery instead and the shelf stays at 9 L. The worker counted
 *   21. Nothing anywhere says the count is now wrong, and every report built on
 *   that item is out by 12 L until someone notices.
 *
 * So: before the record is changed, find the counts that folded it in, say what
 * the change does to each, and refuse to do it silently. The remedy is not a
 * new mechanism — it is `reconcileCount`, which re-runs the count against the
 * corrected books with the same counted numbers.
 *
 * ---------------------------------------------------------------------------
 * What counts as affected
 * ---------------------------------------------------------------------------
 *
 * Deliberately narrow, so a warning means something:
 *
 *  - the record is still PENDING. Only a pending record is folded in as pending
 *    work; an approved one is in the ledger, where the count read it like any
 *    other movement.
 *  - the count is APPROVED. A pending count has booked nothing yet, so there is
 *    nothing to correct — it will be measured afresh whenever it is approved.
 *  - the record's business date is on or before the count's. A delivery that
 *    arrived after the shelf was counted was never on it.
 *  - the count has a line for one of the record's items, and that line is not
 *    excluded from the reports.
 *  - the record existed when the count was approved. One entered afterwards was
 *    not part of the position the count was measured against.
 */

export type PendingChangeKind = "purchase" | "waste";

/** What the record is about to become. */
export type PendingChange =
  /** Rejected, cancelled or deleted: it will fold in nothing. */
  | { action: "remove" }
  /**
   * Edited: the base quantity it will fold in per item. An item missing from
   * the map is being removed from the record.
   *
   * `effectiveOn` is the record's new business date when the edit moves it. A
   * date is as load-bearing as a quantity here: moving a delivery to a day
   * AFTER a count means the count's shelf never held those goods, so the fold
   * goes to nothing even though the quantity did not change.
   */
  | {
      action: "edit";
      baseQtyByItem: ReadonlyMap<string, number>;
      effectiveOn?: string;
      /**
       * The record's new arrival moment, where the edit sets one. `undefined`
       * means the edit says nothing about it and the stored value stands —
       * which is not the same as `null`, the owner erasing a time known to be
       * wrong. Only read for the saved-answer conflicts below; the recorded
       * moment never moves a quantity or a period.
       */
      effectiveAt?: string | null;
    };

export interface CountImpactLine {
  inventoryItemId: string;
  itemName: string;
  stockUnit: string;
  /**
   * The SIGNED quantity this record contributed to the count's expected
   * position: positive for a delivery (goods arrived), negative for waste
   * (goods gone).
   */
  foldedBaseQty: number;
  /** What it will contribute after the change. */
  remainingBaseQty: number;
  /**
   * What the shelf will need in order to match the count again, in base units.
   * Positive means the shelf will be left too LOW by this much.
   *
   * It is the difference between the two folds, which is the whole error: the
   * count moved the shelf by `counted - expected`, and `expected` included the
   * old fold.
   */
  correctionBaseQty: number;
  /** The same, in the item's stock unit, for showing the owner. */
  correctionStockQty: number;
  /**
   * `correctionBaseQty` priced at the item's current average — an estimate of
   * how far the books are out, not a figure anyone will book. What actually
   * gets booked is whatever re-running the count computes, at the prices then.
   */
  correctionValueFils: number;
  /**
   * The record is dated on the count's OWN business date, where the order
   * cannot be settled from the dates alone.
   *
   * Since migration 20260820 it usually CAN be settled: from a time recorded
   * on both sides, or from the answer the owner saved in
   * `count_receipt_order`. Where one of those exists the count already
   * accounted for this delivery correctly and the flag is informational. It
   * stays a flag rather than becoming silence because the remaining case is
   * real — a historical record with no time and no saved answer, resting on
   * the documented default — and that is precisely the case where a change to
   * the record leaves the count's figures wrong with nothing to say so.
   */
  sameDay: boolean;
}

export interface AffectedCount {
  countId: string;
  /** The business date the count reports on. */
  effectiveOn: string;
  countedAt: string;
  lines: CountImpactLine[];
  /** Net of every line's `correctionValueFils`. */
  netCorrectionValueFils: number;
}

/**
 * A saved "did this arrive before or after the count?" answer that the change
 * about to be made contradicts.
 *
 * Separate from `AffectedCount`, and for a different hazard. That one is about
 * a PENDING record whose quantity or date the count folded in. This one is
 * about an answer the owner SAVED, which outranks the recorded times by design
 * — so correcting a delivery's time does not, on its own, change anything the
 * count computes. The saved answer goes on winning, silently, with a recorded
 * fact now sitting beside it saying otherwise. That is the one case where
 * storing the answer (which the owner asked for, to stop being asked twice)
 * can hold a count to a judgement its own evidence has overtaken.
 *
 * So the correction is allowed, and it is never silent: the owner is told
 * which counts hold an answer about this delivery and what the times now say,
 * and can keep the answer, clear it so the times decide, or replace it.
 */
export interface ReceiptOrderConflict {
  countId: string;
  /** The business date the count reports on. */
  countEffectiveOn: string;
  /** What the owner saved: true means the goods arrived after the shelf was counted. */
  savedArrivedAfter: boolean;
  /**
   * What the two recorded times would say after the change, or null where one
   * side still has no time — in which case the saved answer remains the only
   * thing that can settle it and nothing is in conflict.
   */
  derivedArrivedAfter: boolean | null;
  /**
   * The delivery is moving off the count's own day entirely, so the question
   * the answer answers stops existing: a date alone now settles it.
   */
  noLongerSameDay: boolean;
}

export interface CountImpact {
  kind: PendingChangeKind;
  recordId: string;
  counts: AffectedCount[];
  /** True when any line is dated on its count's own day, so the answer is a judgement. */
  anySameDay: boolean;
  /** Saved ordering answers this change would contradict. */
  orderConflicts: ReceiptOrderConflict[];
}

/** The error a guarded service throws when the owner has not confirmed yet. */
export const COUNT_IMPACT_UNCONFIRMED =
  "This change affects an approved inventory count. Review what it does to " +
  "the count, then confirm to go ahead.";

export class CountImpactError extends Error {
  readonly impact: CountImpact;
  constructor(impact: CountImpact) {
    super(COUNT_IMPACT_UNCONFIRMED);
    this.name = "CountImpactError";
    this.impact = impact;
  }
}

/** What a guarded service accepts from the owner once they have seen the warning. */
export interface CountImpactConfirmation {
  /**
   * The owner has seen the affected counts and wants the change anyway.
   *
   * There is no option to forbid the change. A pending record is often wrong
   * precisely because a human made a mistake, and refusing to let them fix it
   * would be worse than the inconsistency. The requirement is that it is never
   * silent.
   */
  confirmCountImpact?: boolean;
}

/**
 * Work out which approved counts a change to a pending purchase or waste entry
 * would leave measured against a position that never happened.
 *
 * Read-only. Safe to call from a page that is only showing the owner what the
 * change would do.
 */
export async function describeCountImpact(
  db: SupabaseClient,
  kind: PendingChangeKind,
  recordId: string,
  change: PendingChange,
): Promise<CountImpact> {
  const none: CountImpact = {
    kind,
    recordId,
    counts: [],
    anySameDay: false,
    orderConflicts: [],
  };

  /*
   * Saved answers first, and on their own terms.
   *
   * This check is NOT limited to a pending record. An approved delivery is in
   * the ledger, so the fold-in hazard below cannot touch it — but a count can
   * still hold a saved answer about it, and correcting its time is exactly the
   * case where that answer silently outranks the evidence. The two hazards are
   * independent, so neither early return may skip the other.
   */
  const orderConflicts =
    kind === "purchase"
      ? await findReceiptOrderConflicts(db, recordId, change)
      : [];

  const record =
    kind === "purchase"
      ? await readPendingPurchase(db, recordId)
      : await readPendingWaste(db, recordId);
  // Not pending, or gone: nothing folded it in as pending work.
  if (!record) return { ...none, orderConflicts };

  const counts = await listApprovedCountsTouchingItems(
    db,
    [...record.foldByItem.keys()],
    record.effectiveOn,
  );
  if (counts.length === 0) return { ...none, orderConflicts };

  const items = new Map(
    (await listInventoryItems(db)).map((i) => [i.id, i]),
  );

  const affected: AffectedCount[] = [];
  for (const { count, lines } of counts) {
    const countDate = count.effectiveOn;
    // A count with no business date predates the column; it cannot be placed
    // against the record's date, so it is left alone rather than guessed at.
    if (!countDate || countDate < record.effectiveOn) continue;
    /*
     * The count has to have been approved AFTER the record was entered. One
     * approved first never saw it, so its variance owes the record nothing.
     */
    const reviewedAt = count.reviewedAt;
    if (!reviewedAt || reviewedAt < record.createdAt) continue;

    const impactLines: CountImpactLine[] = [];
    for (const line of lines) {
      // An excluded line is out of the reports by the owner's decision; its
      // reconciliation is not what anyone is reading.
      if (line.excludedAt) continue;

      const folded = record.foldByItem.get(line.inventoryItemId);
      if (folded === undefined) continue;

      const remaining = remainingFold(
        record.sign,
        change,
        line.inventoryItemId,
        countDate,
      );
      const correction = folded - remaining;
      if (correction === 0) continue;

      const item = items.get(line.inventoryItemId);
      if (!item) continue;

      impactLines.push(
        describeLine(item, folded, remaining, correction, countDate, record),
      );
    }

    if (impactLines.length === 0) continue;
    affected.push({
      countId: count.id,
      effectiveOn: countDate,
      countedAt: count.countedAt,
      lines: impactLines,
      netCorrectionValueFils: impactLines.reduce(
        (sum, l) => sum + l.correctionValueFils,
        0,
      ),
    });
  }

  if (affected.length === 0) return { ...none, orderConflicts };
  return {
    kind,
    recordId,
    orderConflicts,
    // Oldest first: corrections run in date order, because each count's
    // variance is derived from the position the one before it left.
    counts: affected.sort((a, b) =>
      a.effectiveOn === b.effectiveOn
        ? a.countedAt.localeCompare(b.countedAt)
        : a.effectiveOn.localeCompare(b.effectiveOn),
    ),
    anySameDay: affected.some((c) => c.lines.some((l) => l.sameDay)),
  };
}

/**
 * Refuse a change to a pending record that would leave an approved count
 * measured against a position that never happened — unless the owner has
 * confirmed they know.
 *
 * Throws `CountImpactError`, which carries the impact so the caller can show it
 * and let the owner decide. Nothing is written either way.
 */
export async function assertCountImpactConfirmed(
  db: SupabaseClient,
  kind: PendingChangeKind,
  recordId: string,
  change: PendingChange,
  confirmation: CountImpactConfirmation = {},
): Promise<CountImpact> {
  const impact = await describeCountImpact(db, kind, recordId, change);
  const hasImpact =
    impact.counts.length > 0 || impact.orderConflicts.length > 0;
  if (hasImpact && !confirmation.confirmCountImpact) {
    throw new CountImpactError(impact);
  }
  return impact;
}

// ---------------------------------------------------------------------------

interface PendingRecord {
  /** Base quantity folded into the expected position, per item, SIGNED. */
  foldByItem: Map<string, number>;
  /** +1 for goods arriving, -1 for goods leaving. */
  sign: 1 | -1;
  /** The record's business date. */
  effectiveOn: string;
  createdAt: string;
}

async function readPendingPurchase(
  db: SupabaseClient,
  id: string,
): Promise<PendingRecord | null> {
  const purchase = await getPurchase(db, id);
  if (!purchase || purchase.status !== "needs_review") return null;

  const foldByItem = new Map<string, number>();
  // A purchase can list the same item twice; the fold is their sum, the same
  // way `listUnlandedReceiptLines` feeds it to the expected position.
  for (const line of await getPurchaseItems(db, id)) {
    foldByItem.set(
      line.inventoryItemId,
      (foldByItem.get(line.inventoryItemId) ?? 0) + line.baseQty,
    );
  }
  return {
    foldByItem,
    sign: 1,
    // The day the goods arrived, which is what the fold is dated by.
    effectiveOn: purchase.purchasedOn,
    createdAt: purchase.createdAt,
  };
}

async function readPendingWaste(
  db: SupabaseClient,
  id: string,
): Promise<PendingRecord | null> {
  const log = await getWasteLog(db, id);
  if (!log || log.status !== "needs_review") return null;

  return {
    // Waste took stock OFF the shelf, so it folds in negative.
    foldByItem: new Map([[log.inventoryItemId, -log.baseQty]]),
    sign: -1,
    effectiveOn: log.effectiveOn ?? log.occurredAt.slice(0, 10),
    createdAt: log.createdAt,
  };
}

/** The signed fold the record will contribute to THIS count after the change. */
function remainingFold(
  sign: 1 | -1,
  change: PendingChange,
  inventoryItemId: string,
  countDate: string,
): number {
  if (change.action === "remove") return 0;
  // Moved past the count's own date: whatever its quantity, it is no longer
  // part of the shelf that was counted.
  if (change.effectiveOn !== undefined && change.effectiveOn > countDate) {
    return 0;
  }
  const qty = change.baseQtyByItem.get(inventoryItemId);
  if (qty === undefined) return 0;
  return sign * Math.abs(qty);
}

function describeLine(
  item: InventoryItem,
  folded: number,
  remaining: number,
  correction: number,
  countDate: string,
  record: PendingRecord,
): CountImpactLine {
  return {
    inventoryItemId: item.id,
    itemName: item.name,
    stockUnit: item.stockUnit,
    foldedBaseQty: folded,
    remainingBaseQty: remaining,
    correctionBaseQty: correction,
    // Rounded to the 3 decimals every quantity is shown at.
    correctionStockQty:
      Math.round((correction / (item.basePerStock || 1)) * 1000) / 1000,
    correctionValueFils: Math.round(correction * fallbackUnitCostFils(item)),
    sameDay: record.effectiveOn === countDate,
  };
}

/**
 * Which counts hold a saved ordering answer about this delivery that the
 * pending change would contradict.
 *
 * Only APPROVED counts. A pending count has booked nothing, so an answer
 * attached to it describes figures that do not exist yet and will be
 * recomputed from whatever is true when it is approved.
 *
 * Two kinds of contradiction, and nothing else counts as one:
 *
 *  - the delivery is moving off the count's own day, so the question the
 *    answer settles stops existing — a date decides it from then on;
 *  - both sides now carry a recorded moment and those moments imply the
 *    opposite of what was saved.
 *
 * A change that leaves the delivery on the same day with no time on one side
 * or the other is NOT a conflict: the saved answer is still the only evidence
 * there is, and warning about it would be noise on top of a correction the
 * owner already knows they are making.
 */
async function findReceiptOrderConflicts(
  db: SupabaseClient,
  purchaseId: string,
  change: PendingChange,
): Promise<ReceiptOrderConflict[]> {
  const countIds = await listCountsDecidedForPurchase(db, purchaseId);
  if (countIds.length === 0) return [];

  const purchase = await getPurchase(db, purchaseId);
  if (!purchase) return [];

  // What the delivery will look like after the change. `remove` leaves the
  // stored values alone — rejecting a delivery does not re-time it — and the
  // conflict then rests on the fold-in hazard, which is already reported.
  const nextDate =
    change.action === "edit"
      ? (change.effectiveOn ?? purchase.purchasedOn)
      : purchase.purchasedOn;
  const nextAt =
    change.action === "edit" && change.effectiveAt !== undefined
      ? change.effectiveAt
      : purchase.effectiveAt;

  const conflicts: ReceiptOrderConflict[] = [];
  for (const countId of countIds) {
    const count = await getInventoryCount(db, countId);
    if (!count || count.status !== "approved") continue;
    const countDate = count.effectiveOn;
    if (!countDate) continue;

    const saved = await savedReceiptOrderFlags(db, countId);
    const savedArrivedAfter = saved.get(purchaseId);
    if (savedArrivedAfter === undefined) continue;

    const noLongerSameDay = nextDate !== countDate;
    const derivedArrivedAfter = bothTimed(nextAt, count.effectiveAt)
      ? Date.parse(nextAt!) > Date.parse(count.effectiveAt!)
      : null;

    const contradicts =
      noLongerSameDay ||
      (derivedArrivedAfter !== null &&
        derivedArrivedAfter !== savedArrivedAfter);
    if (!contradicts) continue;

    conflicts.push({
      countId,
      countEffectiveOn: countDate,
      savedArrivedAfter,
      derivedArrivedAfter,
      noLongerSameDay,
    });
  }
  return conflicts;
}

/** Both sides carry a moment that parses, so the times can settle the order. */
function bothTimed(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (a == null || b == null) return false;
  return !Number.isNaN(Date.parse(a)) && !Number.isNaN(Date.parse(b));
}
