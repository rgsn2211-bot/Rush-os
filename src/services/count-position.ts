import type { SupabaseClient } from "@supabase/supabase-js";
import type { StockState } from "@/lib/calculations/costing";
import {
  arrivedAfterIds,
  expectedBaseQtyAsAt,
  positionAsAt,
  resolveSameDayOrder,
  sameDayReceipts,
  type MovementRow,
  type PendingMovement,
  type PositionAsAtOptions,
  type ReceiptDates,
  type SameDayResolution,
} from "@/lib/calculations/stock-position";
import { listCostHistoryForItems } from "@/repositories/inventory-cost-history";
import { listInventoryItems } from "@/repositories/inventory-items";
import type { InventoryItem } from "@/types/inventory";
import {
  getPurchaseReceiptTiming,
  listUnlandedReceiptLines,
} from "@/repositories/purchases";
import { listUnappliedWasteLines } from "@/repositories/waste";

/**
 * Rebuild what the books said each item held on a given business date.
 *
 * This is the input a physical count has to be measured against, and getting it
 * from `inventory_items.stock_base_qty` — which only ever holds the position NOW
 * — is the whole of BUG 1. Three sources are needed to answer it honestly:
 *
 *  1. `inventory_cost_history`, the landed movements. It reconciles exactly
 *     against every item, but its `occurred_on` is not always the business date,
 *     so each receipt's date is resolved through `purchases.purchased_on`.
 *  2. Receipts recorded but not yet approved. The goods are on the shelf and
 *     were counted; the ledger has no row for them yet.
 *  3. Waste recorded but not yet approved. The goods are already off the shelf
 *     and were not counted; the ledger has no row for them yet.
 *
 * Leaving (2) and (3) out is what made approval order matter. Including them is
 * what makes the two orders in the owner's milk case produce the same books.
 *
 * Read in four queries regardless of how many items the count covers.
 */

export interface ItemPosition {
  /** From landed ledger movements only — the value side is trustworthy here. */
  landed: StockState;
  /** Landed quantity plus anything recorded for the date and still pending. */
  expectedBaseQty: number;
  /** The pending movements folded in, so the review page can name them. */
  pending: PendingMovement[];
}

/**
 * The inputs an expected position was computed from, in a form the database can
 * re-check under its own locks.
 *
 * Every figure a count books is derived from a position read over one
 * connection and written over another. Between the two, a POS file can import,
 * a delivery can be approved or a receipt can be re-dated — and the deltas
 * already computed would then be applied to a shelf they no longer describe.
 * `apply_count_approval` recomputes each of these at write time and abandons
 * the transaction if any has moved.
 *
 * Live stock is not here: it is guarded per line, because each line already
 * carries the position its own delta was computed against. These six are the
 * inputs that can move WITHOUT live stock moving.
 */
/**
 * A moment, spelled the one way Postgres and JavaScript spell it identically.
 *
 * EPOCH MILLISECONDS as a decimal string. Postgres renders a timestamptz as
 * `2026-12-01 19:00:00+00` and PostgREST hands JavaScript
 * `2026-12-01T19:00:00+00:00`; those two never compare equal, so a guard term
 * built from either rendering would refuse every approval involving a timed
 * delivery. `extract(epoch ...) * 1000` and `Date.parse` agree exactly, with no
 * zone text, separator or format for the two sides to disagree about.
 *
 * `-` for a moment nobody recorded, so that a record gaining its FIRST time is
 * a change the guard notices rather than one that vanishes into a NULL.
 */
export function stampOf(at: string | null | undefined): string {
  if (at == null) return "-";
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? "-" : String(ms);
}

export interface CountGuard {
  /** Highest ledger row seen for these items — catches a movement that nets to zero. */
  maxSeq: number;
  /** `id:date:time` per receipt awaiting approval: on the shelf, not in the ledger. */
  pendingPurchases: string[];
  /** `id:date` per waste entry awaiting approval: off the shelf, not in the ledger. */
  pendingWaste: string[];
  /** `id:date:time` per landed receipt — editing either re-orders a movement. */
  receiptDates: string[];
  /**
   * The count's own moment, epoch milliseconds or `-`.
   *
   * One half of every same-day comparison. Correcting it in a second tab while
   * the review page is open would change which deliveries the expected position
   * includes, with every item-keyed term above still matching exactly.
   */
  countEffectiveAt: string;
  /**
   * The saved answers for this count: `purchaseId:1` after, `purchaseId:0` on
   * the shelf. They outrank the recorded times, so clearing or flipping one
   * moves the figures as surely as re-timing a delivery does.
   */
  receiptOrder: string[];
}

export interface CountPositions {
  byItem: Map<string, ItemPosition>;
  /**
   * Purchases dated on the count's own day, landed or not.
   *
   * A date alone cannot say whether such a delivery was on the shelf that was
   * counted. Since migration 20260820 two things can: a time recorded on both
   * sides, or an answer the owner saved. See `sameDayOrder`.
   */
  sameDayPurchaseIds: string[];
  /**
   * How each of those was settled, and on what basis.
   *
   * The owner sees the basis, because "you told me", "I worked it out from the
   * recorded times" and "nobody knows, so I assumed" are three different
   * degrees of confidence and showing them identically would present a guess as
   * a judgement.
   */
  sameDayOrder: SameDayResolution[];
  /**
   * The items, already read here. Planning a line needs the live position and
   * the cost-fallback fields, and reading them again per line would be a second
   * read of the same rows — and a second chance for them to disagree.
   */
  itemsById: Map<string, InventoryItem>;
  guard: CountGuard;
}

export interface BuildCountPositionsOptions extends PositionAsAtOptions {
  /**
   * Signed adjustments that say where each item's shelf will stand when the
   * plan is applied, rather than where it stands right now.
   *
   * One caller: correcting an already-approved count. The correction reverts
   * the count's effect and then re-reconciles, and both have to go to the
   * database as one transaction — so the plan is computed before the revert has
   * happened, against the position it will leave. The deltas are the count's
   * own usage rows added back, which is exactly what the revert does, and
   * `apply_count_edit` re-checks the prediction against the locked row before
   * writing, so an error here is refused rather than applied.
   *
   * It deliberately does NOT move the EXPECTED position, only the live figures
   * a line is planned from (`itemsById`). The expected position is already
   * invariant across the revert: `excludeSourceId` unwinds the count's own
   * ledger rows, and the revert changes live stock by exactly the sum of those
   * rows, so unwinding them from either side of it lands on the same number.
   * Adjusting the unwind's starting point too would subtract the count's effect
   * twice.
   */
  liveDeltaByItem?: ReadonlyMap<string, StockState>;
  /**
   * The moment the shelves were counted, where it was recorded.
   *
   * Null or absent for every count taken before migration 20260820 and for any
   * entered without a time — in which case the ordering falls through to a
   * saved decision or to the default, exactly as it did before this existed.
   */
  countEffectiveAt?: string | null;
  /**
   * Decisions the owner has already saved for this count, by purchase id.
   *
   * Read by the caller rather than here, because the preview must not write and
   * the service that approves must save BEFORE it computes — so who reads and
   * who writes is a decision that belongs one level up.
   */
  savedReceiptOrder?: ReadonlyMap<string, boolean>;
}

export async function buildCountPositions(
  db: SupabaseClient,
  effectiveOn: string,
  inventoryItemIds: string[],
  options: BuildCountPositionsOptions = {},
): Promise<CountPositions> {
  const itemIds = [...new Set(inventoryItemIds)];
  if (itemIds.length === 0) {
    return {
      byItem: new Map(),
      sameDayPurchaseIds: [],
      sameDayOrder: [],
      itemsById: new Map(),
      guard: {
        maxSeq: 0,
        pendingPurchases: [],
        pendingWaste: [],
        receiptDates: [],
        countEffectiveAt: stampOf(options.countEffectiveAt ?? null),
        receiptOrder: [],
      },
    };
  }
  const wanted = new Set(itemIds);

  const [history, unlanded, unappliedWaste, items] = await Promise.all([
    listCostHistoryForItems(db, itemIds),
    listUnlandedReceiptLines(db),
    listUnappliedWasteLines(db),
    listInventoryItems(db),
  ]);
  /*
   * The position is recovered by unwinding later movements from where each item
   * stands NOW — not from where a caller says it is about to stand. See
   * `liveDeltaByItem`: the count's own rows are unwound either way, so the
   * expected position does not move when its effect is reverted.
   */
  const liveByItem = new Map(
    items.map((i) => [
      i.id,
      { baseQty: i.stockBaseQty, valueFils: i.stockValueFils },
    ]),
  );

  /*
   * The live figures a line is PLANNED from, which do move: a delta is a delta
   * on a particular position, and the applier checks it against that one.
   */
  const planFrom = items.map((i) => {
    const delta = options.liveDeltaByItem?.get(i.id);
    if (!delta) return i;
    return {
      ...i,
      stockBaseQty: i.stockBaseQty + delta.baseQty,
      stockValueFils: i.stockValueFils + delta.valueFils,
    };
  });

  // Every receipt movement's true date, in one read.
  const landedPurchaseIds = [
    ...new Set(
      history
        .filter(
          (h) =>
            (h.sourceType === "purchase" ||
              h.sourceType === "purchase_reverse") &&
            h.sourceId !== null,
        )
        .map((h) => h.sourceId as string),
    ),
  ];
  /*
   * Pending receipts belong in the timing read too, and this is easy to miss:
   * they have no ledger row, so they are absent from `history` and their ids
   * never appear above — yet a delivery awaiting approval is exactly the kind
   * that is dated on a count's own day, and without its `effective_at` the
   * ordering would fall back to the default even though the time was recorded.
   *
   * Only the dates of LANDED receipts go into the guard, which is why the two
   * lists stay separate rather than being merged into one.
   */
  const purchaseIds = [
    ...new Set([
      ...landedPurchaseIds,
      ...unlanded
        .filter((l) => wanted.has(l.inventoryItemId))
        .map((l) => l.purchaseId),
    ]),
  ];
  const timing = await getPurchaseReceiptTiming(db, purchaseIds);
  const receiptDates: ReceiptDates = new Map(
    [...timing].map(([id, t]) => [id, t.purchasedOn]),
  );
  const receiptTimes = new Map<string, string | null>(
    [...timing].map(([id, t]) => [id, t.effectiveAt]),
  );

  const rowsByItem = new Map<string, MovementRow[]>();
  for (const h of history) {
    const row: MovementRow = {
      sourceType: h.sourceType,
      sourceId: h.sourceId,
      occurredOn: h.occurredOn,
      qtyDelta: h.qtyDelta,
      valueDeltaFils: h.valueDeltaFils,
    };
    const list = rowsByItem.get(h.inventoryItemId);
    if (list) list.push(row);
    else rowsByItem.set(h.inventoryItemId, [row]);
  }

  const pendingByItem = new Map<string, PendingMovement[]>();
  const addPending = (p: PendingMovement) => {
    if (!wanted.has(p.inventoryItemId)) return;
    const list = pendingByItem.get(p.inventoryItemId);
    if (list) list.push(p);
    else pendingByItem.set(p.inventoryItemId, [p]);
  };
  for (const line of unlanded) {
    addPending({
      kind: "purchase",
      sourceId: line.purchaseId,
      inventoryItemId: line.inventoryItemId,
      effectiveOn: line.purchasedOn,
      qtyDelta: line.baseQty,
    });
  }
  for (const line of unappliedWaste) {
    addPending({
      kind: "waste",
      sourceId: line.wasteLogId,
      inventoryItemId: line.inventoryItemId,
      effectiveOn: line.effectiveOn,
      // Waste took stock OFF the shelf.
      qtyDelta: -line.baseQty,
    });
  }

  /*
   * FIRST PASS: which deliveries share the count's date.
   *
   * This has to happen before any position is computed, because the answer to
   * "was this delivery on the shelf?" decides whether its quantity is inside
   * the expected position or outside it. Computing positions first and
   * resolving afterwards would mean resolving against figures already built on
   * an unresolved assumption.
   */
  const sameDay = new Set<string>();
  for (const itemId of itemIds) {
    for (const id of sameDayReceipts(
      rowsByItem.get(itemId) ?? [],
      receiptDates,
      effectiveOn,
      pendingByItem.get(itemId) ?? [],
    )) {
      sameDay.add(id);
    }
  }
  const sameDayPurchaseIds = [...sameDay];

  /*
   * Settle each one: a decision the owner saved, else the two recorded times,
   * else the documented default. `options.receivedAfterCount` is the answer
   * travelling with THIS request — the owner's toggle on the review page —
   * and it sits above the saved decision so the preview's figures move as they
   * click, before anything is written.
   *
   * A list that is PRESENT is a complete answer over the same-day set, not a
   * set of additions: an id in it arrived after, an id left out of it arrived
   * before. That is what lets the owner untick a delivery a saved answer says
   * arrived after and watch the figures move. An ABSENT list (`undefined`) is
   * silence — every path that never showed the panel — and answers nothing,
   * so the saved decision, then the times, then the default still apply.
   *
   * The same present/absent test decides what gets WRITTEN
   * (`receiptOrderRows`), so the figures a count is planned from and the
   * answer recorded against it cannot disagree. Reading an id missing from a
   * present list as silence instead would book the saved ordering and then
   * save its opposite, and the next re-run would move the money.
   */
  const answering = options.receivedAfterCount !== undefined;
  const flagged = new Set(options.receivedAfterCount ?? []);
  const resolutions = resolveSameDayOrder(
    sameDayPurchaseIds,
    options.countEffectiveAt ?? null,
    receiptTimes,
    new Map([
      ...(options.savedReceiptOrder ?? new Map<string, boolean>()),
      ...(answering
        ? sameDayPurchaseIds.map((id) => [id, flagged.has(id)] as const)
        : []),
    ]),
  );

  /*
   * The effective unwind list, in the shape `positionAsAt` already takes. The
   * calculation layer needs no change: it goes on consuming a plain list of
   * purchase ids, and all the precedence lives in `resolveSameDayOrder`.
   */
  const positionOptions = {
    ...options,
    receivedAfterCount: arrivedAfterIds(resolutions),
  };

  // SECOND PASS: the positions, now that the ordering is settled.
  const byItem = new Map<string, ItemPosition>();
  for (const itemId of itemIds) {
    const rows = rowsByItem.get(itemId) ?? [];
    const pending = pendingByItem.get(itemId) ?? [];
    const live = liveByItem.get(itemId) ?? { baseQty: 0, valueFils: 0 };
    const landed = positionAsAt(
      live,
      rows,
      receiptDates,
      effectiveOn,
      positionOptions,
    );
    byItem.set(itemId, {
      landed,
      expectedBaseQty: expectedBaseQtyAsAt(
        landed,
        pending,
        effectiveOn,
        positionOptions,
      ),
      pending: pending.filter((p) => p.effectiveOn <= effectiveOn),
    });
  }

  /*
   * The guard, built from the very reads the arithmetic above used — not from a
   * fresh query, which could already disagree with them.
   *
   * Order does not matter: `apply_count_approval` re-sorts both sides in SQL,
   * so the two never have to agree on how text collates. Duplicates do matter,
   * because the database side selects DISTINCT.
   */
  const guard: CountGuard = {
    maxSeq: history.reduce((max, h) => (h.seq > max ? h.seq : max), 0),
    /*
     * `id:purchased_on:effective_at`. A receipt awaiting approval is exactly
     * the kind that gets counted on its own day, so re-timing one moves the
     * expected position with no ledger row and no stock figure to show for it.
     */
    pendingPurchases: [
      ...new Set(
        unlanded
          .filter((l) => wanted.has(l.inventoryItemId))
          .map(
            (l) =>
              `${l.purchaseId}:${l.purchasedOn}:${stampOf(
                receiptTimes.get(l.purchaseId) ?? null,
              )}`,
          ),
      ),
    ].sort(),
    pendingWaste: [
      ...new Set(
        unappliedWaste
          .filter((l) => wanted.has(l.inventoryItemId))
          .map((l) => `${l.wasteLogId}:${l.effectiveOn}`),
      ),
    ].sort(),
    /*
     * `id:purchased_on:effective_at`, matching `check_count_guard` as replaced
     * by migration 20260820. The time belongs here for exactly the reason the
     * date does: editing it re-orders a movement against the count while every
     * stock figure stays put, so nothing else in the guard can see it. `-`
     * stands in for a time nobody recorded, so that a receipt gaining its
     * FIRST time is a change the guard notices rather than one it drops.
     */
    receiptDates: [
      ...new Set(
        landedPurchaseIds
          .filter((id) => receiptDates.has(id))
          .map((id) => {
            /*
             * EPOCH MILLISECONDS, matching `check_count_guard`, and not the
             * ISO string PostgREST hands us. Postgres renders a timestamptz as
             * `2026-12-01 19:00:00+00` and PostgREST as
             * `2026-12-01T19:00:00+00:00`; the two never compare equal, so a
             * text spelling here would make the guard refuse every approval
             * with a timed receipt. An integer of milliseconds is the one
             * spelling both languages produce identically.
             */
            return `${id}:${receiptDates.get(id)}:${stampOf(
              receiptTimes.get(id) ?? null,
            )}`;
          }),
      ),
    ].sort(),
    countEffectiveAt: stampOf(options.countEffectiveAt ?? null),
    /*
     * What is saved, read back from the same map the resolver consulted — NOT
     * the resolutions it produced. The guard's question is "has the stored
     * answer changed since the plan was computed?", and a derived or default
     * resolution was never stored, so including it would compare a row that
     * does not exist against one that does and refuse every such approval.
     */
    receiptOrder: [
      ...(options.savedReceiptOrder ?? new Map<string, boolean>()),
    ]
      .map(([id, after]) => `${id}:${after ? 1 : 0}`)
      .sort(),
  };

  return {
    byItem,
    sameDayPurchaseIds,
    sameDayOrder: resolutions,
    itemsById: new Map(planFrom.map((i) => [i.id, i])),
    guard,
  };
}
