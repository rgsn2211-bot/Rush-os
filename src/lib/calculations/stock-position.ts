/**
 * The stock position as at a BUSINESS date, rebuilt from the movement ledger.
 *
 * Why this exists: a physical count is taken on one day and approved on
 * another. `inventory_items.stock_base_qty` only ever holds the position NOW,
 * so comparing a count against it books every movement in between as shrinkage
 * or overage — on top of the COGS those movements already carried. The audit
 * traced a month of coffee written off that way (`docs/audit/INVENTORY-COUNT-ACCURACY.md`,
 * BUG 1). To compare a count against the shelf it actually measured, we need the
 * position as the shelf stood on the count's own date.
 *
 * `inventory_cost_history` can answer that: it reconciles exactly against every
 * item (68 of 68, quantity and value). But its `occurred_on` is not always the
 * business date, because purchase approval used to stamp the approval day
 * (BUG 2) — 118 of 156 purchase rows in production carry a date up to 58 days
 * after the goods arrived. So each purchase movement's date is resolved through
 * the purchase's own `purchased_on` rather than trusted as stored. Historical
 * rows are never rewritten; the true date is derived at read time.
 *
 * The position is recovered by unwinding later movements from the live figure
 * rather than by summing the ledger from zero — see `positionAsAt` for why that
 * direction is the safe one.
 */

import type { StockState } from "./costing";

/** One ledger movement, narrowed to what a position needs. */
export interface MovementRow {
  sourceType: string;
  sourceId: string | null;
  /** The date as stored, which for an older purchase row is the approval day. */
  occurredOn: string;
  qtyDelta: number;
  valueDeltaFils: number;
}

/** `purchased_on` per purchase id — the day the goods physically arrived. */
export type ReceiptDates = ReadonlyMap<string, string>;

/** Movement kinds whose true business date lives on the purchase, not the row. */
const RECEIPT_SOURCES = new Set(["purchase", "purchase_reverse"]);

/**
 * The date a movement belongs to.
 *
 * For a receipt, the day the goods arrived. A `purchase_reverse` takes the SAME
 * date as the receipt it undoes, deliberately: a reversal corrects a receipt
 * (voided, or re-entered at a different quantity), so netting the pair to the
 * receipt date leaves the position correct as at every date after it. The one
 * case this reads wrongly is stock physically returned to a supplier weeks
 * later — which this system has no way to record as distinct from a correction.
 *
 * Falls back to the stored date when the purchase cannot be resolved (deleted,
 * or an opening position with no source at all).
 */
export function effectiveMovementDate(
  row: MovementRow,
  receiptDates: ReceiptDates,
): string {
  if (!RECEIPT_SOURCES.has(row.sourceType) || row.sourceId === null) {
    return row.occurredOn;
  }
  return receiptDates.get(row.sourceId) ?? row.occurredOn;
}

export interface PositionAsAtOptions {
  /**
   * Ignore movements from this source. Used to leave a count's OWN rows out of
   * the position it is measured against — otherwise re-running an approved
   * count would compare it to a shelf that already includes its own correction.
   */
  excludeSourceId?: string | null;
  /**
   * Purchase ids the owner has said arrived AFTER the count was taken.
   *
   * `occurred_on` is a date, not a timestamp, so a delivery on the count's own
   * day is genuinely ambiguous and no rule can infer it from the data. The
   * default treats it as already on the shelf, which is right for a shop that
   * counts at or after close; this is the owner's override for when it is not.
   */
  receivedAfterCount?: readonly string[];
}

/**
 * Whether a movement must be taken back OFF the live position to recover the
 * position as at `date`.
 *
 * Three reasons to unwind a movement:
 *  - it happened after `date`, so the shelf being counted did not include it;
 *  - the owner says that receipt arrived after the count was taken;
 *  - it belongs to the count being measured, whose own correction must not be
 *    part of the position it is measured against (re-running an approved count
 *    would otherwise always find a variance of zero).
 */
function mustUnwind(
  row: MovementRow,
  receiptDates: ReceiptDates,
  date: string,
  options: PositionAsAtOptions,
): boolean {
  if (options.excludeSourceId && row.sourceId === options.excludeSourceId) {
    return true;
  }
  if (
    row.sourceId !== null &&
    RECEIPT_SOURCES.has(row.sourceType) &&
    options.receivedAfterCount?.includes(row.sourceId)
  ) {
    return true;
  }
  // ISO dates compare correctly as strings. Inclusive of `date` itself: a count
  // is taken at or after close, so the day's sales and the day's deliveries are
  // both already in the shelf being counted.
  return effectiveMovementDate(row, receiptDates) > date;
}

/**
 * The quantity and value an item held at the end of `date`, recovered by
 * unwinding later movements from the position it holds NOW.
 *
 * Walking backward from live stock rather than forward from zero is deliberate,
 * and it is the safer of the two:
 *
 *  - When the ledger reconciles against the item — which the audit verified for
 *    all 68 items, quantity and value — the two are arithmetically identical,
 *    because live stock IS the sum of every movement.
 *  - When it does not (an item whose opening stock predates the ledger, a row
 *    lost to a failure between the stock write and the history write), summing
 *    forward would claim the shelf was empty and book the entire on-hand
 *    quantity as an overage. Unwinding backward errs toward the live figure
 *    instead — the number the system uses today — so an incomplete ledger makes
 *    the count no worse than it already is rather than catastrophically wrong.
 *
 * Every row for the item must be passed in, not a pre-filtered window: a
 * purchase row stored under its approval day can belong to a business date
 * weeks earlier, so a filter applied before the dates are resolved would drop
 * movements that count.
 */
export function positionAsAt(
  live: StockState,
  rows: readonly MovementRow[],
  receiptDates: ReceiptDates,
  date: string,
  options: PositionAsAtOptions = {},
): StockState {
  let baseQty = live.baseQty;
  let valueFils = live.valueFils;
  for (const row of rows) {
    if (!mustUnwind(row, receiptDates, date, options)) continue;
    baseQty -= row.qtyDelta;
    valueFils -= row.valueDeltaFils;
  }
  return { baseQty, valueFils };
}

/**
 * A movement the books have recorded but not yet applied to stock.
 *
 * This is the half of the problem the ledger alone cannot answer, and it is
 * what makes approval order genuinely irrelevant rather than merely
 * better-behaved.
 *
 * The owner's milk case: the worker records a 10-bottle delivery and the owner
 * has not approved it, so no ledger row exists — yet the bottles are on the
 * shelf and the worker counted them. Measuring the count against landed
 * movements alone finds 10 bottles that "should not" be there, books a gain,
 * and then the purchase lands them a second time. Including the pending receipt
 * in the expected position makes the count agree with the books, book nothing,
 * and leave the purchase to do its job.
 *
 * The same holds in reverse for waste: a litre logged as thrown out but not yet
 * approved is already gone from the shelf, so a count taken afterwards must not
 * book it as shrinkage and then have the waste approval deduct it again.
 *
 * Quantity only, deliberately. A pending receipt may carry no cost yet (the
 * owner enters it at approval) and pending waste is valued from the average at
 * approval, so neither has a value that could honestly be added here. The
 * variance is valued from the item's own cost instead — see `applyCountVariance`.
 */
export interface PendingMovement {
  kind: "purchase" | "waste";
  /** The purchase or waste log this is waiting on. */
  sourceId: string;
  inventoryItemId: string;
  /** Business date: a purchase's `purchased_on`, a waste log's `effective_on`. */
  effectiveOn: string;
  /** Signed base units: positive for a receipt, negative for waste. */
  qtyDelta: number;
}

/**
 * The quantity the books say sat on the shelf at the end of `date`: landed
 * movements plus anything recorded for that date and still awaiting approval.
 *
 * `receivedAfterCount` applies here too — a same-day delivery the owner says
 * arrived after closing is excluded whether or not it has been approved yet.
 */
export function expectedBaseQtyAsAt(
  landed: StockState,
  pending: readonly PendingMovement[],
  date: string,
  options: PositionAsAtOptions = {},
): number {
  let qty = landed.baseQty;
  for (const p of pending) {
    if (p.effectiveOn > date) continue;
    if (p.kind === "purchase" && options.receivedAfterCount?.includes(p.sourceId)) {
      continue;
    }
    qty += p.qtyDelta;
  }
  return qty;
}

/**
 * Apply a count's variance to stock as a DELTA, not as an absolute set.
 *
 * This is the heart of Fix A. The old code set on-hand to the counted quantity
 * and re-priced what remained, which is only right when nothing has moved since
 * the count — and silently destructive when something has. Adding the variance
 * instead keeps every later movement intact: the count corrects the shelf by
 * the amount it found missing, and the sales, deliveries and waste that
 * followed it stay exactly where they are.
 *
 * Two properties worth stating because they were both bugs before:
 *
 *  - The unit cost is passed in and held CONSTANT. The old path re-valued the
 *    whole position at the average, or at `default_cost_fils` when the position
 *    was empty — which is how five items ended up carrying an average above the
 *    highest price ever paid for them. A count moves goods; it does not reprice
 *    the ones that stay.
 *  - Landing on exactly zero writes the value off exactly. Rounding
 *    `unitCost x variance` could otherwise leave a fil or two of value behind on
 *    an empty shelf, and that crumb would then be the item's entire average.
 */
export function applyCountVariance(
  live: StockState,
  varianceBaseQty: number,
  unitCostFils: number,
): { state: StockState; valueDeltaFils: number } {
  const baseQty = live.baseQty + varianceBaseQty;
  if (baseQty === 0) {
    return {
      state: { baseQty: 0, valueFils: 0 },
      valueDeltaFils: -live.valueFils,
    };
  }
  const valueDeltaFils = Math.round(unitCostFils * varianceBaseQty);
  return {
    state: { baseQty, valueFils: live.valueFils + valueDeltaFils },
    valueDeltaFils,
  };
}

/** One line of what approving a count would do, as the owner is shown it. */
export interface CountPreviewLine {
  inventoryItemId: string;
  itemName: string;
  stockUnit: string;
  basePerStock: number;
  /** What the books say should have been there on the count's date. */
  expectedBaseQty: number;
  /** What the worker wrote down. */
  countedBaseQty: number;
  /** counted − expected. Negative is a shortage. */
  varianceBaseQty: number;
  /** The money the variance books. Negative is a loss. */
  valueDeltaFils: number;
  unitCostFils: number;
}

/**
 * A stable digest of everything that decides what approving a count will book.
 *
 * The owner approves a page of numbers; between seeing them and clicking
 * approve, a delivery can land, waste can be approved, or a POS file can be
 * imported — and every variance on that page moves. Carrying this digest
 * through the approval and recomputing it means a page that has gone stale is
 * refused rather than booking figures the owner never saw.
 *
 * Deliberately covers the money as well as the quantities: the unit cost is in
 * here, so a changed average invalidates the preview too.
 */
export function countFingerprint(
  effectiveOn: string,
  lines: readonly CountPreviewLine[],
  /**
   * How each same-day delivery was ordered against the count.
   *
   * Part of the digest because it is part of what the owner was shown, and
   * because it can change with every stored line untouched: a delivery gains a
   * recorded time, or a saved answer is revised, and the expected quantities
   * move while `lines` reads identically. Optional and defaulting to empty, so
   * a caller with nothing to order — and every count that has no same-day
   * delivery — produces exactly the digest it produced before this argument
   * existed.
   */
  sameDayOrder: readonly SameDayResolution[] = [],
): string {
  const canonical = [...lines]
    .sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId))
    .map((l) =>
      [
        l.inventoryItemId,
        l.expectedBaseQty,
        l.countedBaseQty,
        l.unitCostFils,
      ].join(":"),
    )
    .join("|");
  const order = [...sameDayOrder]
    .sort((a, b) => a.purchaseId.localeCompare(b.purchaseId))
    .map((r) => `${r.purchaseId}:${r.arrivedAfter ? 1 : 0}:${r.source}`)
    .join("|");
  // `order` is appended rather than interleaved, so an empty one leaves the
  // hashed string byte-identical to the two-argument form.
  const suffix = order === "" ? "" : `|${order}`;
  return `${effectiveOn}#${lines.length}#${hash(
    `${effectiveOn}|${canonical}${suffix}`,
  )}`;
}

/**
 * djb2. Not a security hash — it only has to change when the input does, and to
 * do so identically in the browser and on the server with no dependency.
 */
function hash(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) + h + input.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/**
 * The movements dated on the count's own day, for the owner to confirm.
 *
 * Fix C lists these on the review page: they are the only ones whose position
 * relative to the count cannot be derived FROM DATES ALONE. Since 20260820 a
 * delivery and a count may each carry a recorded time, in which case
 * `resolveSameDayOrder` settles it without asking.
 */
export function sameDayReceipts(
  rows: readonly MovementRow[],
  receiptDates: ReceiptDates,
  date: string,
  pending: readonly PendingMovement[] = [],
): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.sourceId === null) continue;
    if (row.sourceType !== "purchase") continue;
    if (effectiveMovementDate(row, receiptDates) === date) ids.add(row.sourceId);
  }
  // A delivery still awaiting approval is just as ambiguous as a landed one,
  // and more likely to be the one in question.
  for (const p of pending) {
    if (p.kind === "purchase" && p.effectiveOn === date) ids.add(p.sourceId);
  }
  return [...ids];
}

/**
 * Where a same-day delivery's position relative to the count came from.
 *
 * Shown to the owner, because "the system worked this out" and "you told it"
 * and "nobody knows, so it assumed" are three different degrees of confidence
 * and a review page that presents them identically is lying by omission.
 */
export type SameDayOrderSource = "saved" | "derived" | "default";

export interface SameDayResolution {
  purchaseId: string;
  /** True: the goods arrived after the shelf was counted, so leave them out. */
  arrivedAfter: boolean;
  source: SameDayOrderSource;
}

/** An instant as milliseconds, or null when it is unparseable or absent. */
function instant(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Settle, for each delivery dated on the count's own day, whether it was on the
 * shelf that was counted.
 *
 * Three sources, in strict precedence:
 *
 *  1. **A decision the owner saved** for this (count, delivery) pair. It wins
 *     even against two recorded timestamps: a person who was in the shop beats
 *     a clock that may have been stamped by the submit button rather than by
 *     the van. It is also the ONLY thing that can settle a historical record,
 *     where no time exists and none ever will — the 4 December 2026 count being
 *     the case that prompted all of this.
 *
 *  2. **The two recorded timestamps**, when both exist. Compared as instants,
 *     not as strings: the same moment written `2026-12-04T20:30:00+03:00` and
 *     `2026-12-04T17:30:00Z` must tie, and a string compare would not.
 *
 *  3. **The documented default** — the goods were on the shelf when counted.
 *     Right for a shop that counts at or after close, and exactly what this
 *     system did before timestamps existed. A record with neither a saved
 *     answer nor both times therefore behaves precisely as it always has, which
 *     is what makes this change inert on five months of history.
 *
 * A tie resolves to "already on the shelf". Equal instants are not evidence the
 * delivery came later, and the default is the conservative reading.
 *
 * Pure: no clock, no I/O. The caller supplies the saved decisions and the times.
 */
export function resolveSameDayOrder(
  sameDayPurchaseIds: readonly string[],
  countEffectiveAt: string | null,
  receiptTimes: ReadonlyMap<string, string | null>,
  savedDecisions: ReadonlyMap<string, boolean>,
): SameDayResolution[] {
  const countAt = instant(countEffectiveAt);

  return sameDayPurchaseIds.map((purchaseId) => {
    const saved = savedDecisions.get(purchaseId);
    if (saved !== undefined) {
      return { purchaseId, arrivedAfter: saved, source: "saved" as const };
    }

    const receiptAt = instant(receiptTimes.get(purchaseId));
    if (countAt !== null && receiptAt !== null) {
      return {
        purchaseId,
        arrivedAfter: receiptAt > countAt,
        source: "derived" as const,
      };
    }

    return { purchaseId, arrivedAfter: false, source: "default" as const };
  });
}

/**
 * The resolutions that mean "leave these goods out", in the shape
 * `PositionAsAtOptions.receivedAfterCount` already takes.
 *
 * Deliberately a separate step: it lets the resolution — which the owner sees,
 * with its provenance — stay the single source of truth, while the unwinding
 * logic in `mustUnwind` and `expectedBaseQtyAsAt` goes on taking a plain list
 * of ids and needs no change at all.
 */
export function arrivedAfterIds(
  resolutions: readonly SameDayResolution[],
): string[] {
  return resolutions.filter((r) => r.arrivedAfter).map((r) => r.purchaseId);
}
