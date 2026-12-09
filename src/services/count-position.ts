import type { SupabaseClient } from "@supabase/supabase-js";
import type { StockState } from "@/lib/calculations/costing";
import {
  expectedBaseQtyAsAt,
  positionAsAt,
  sameDayReceipts,
  type MovementRow,
  type PendingMovement,
  type PositionAsAtOptions,
  type ReceiptDates,
} from "@/lib/calculations/stock-position";
import { listCostHistoryForItems } from "@/repositories/inventory-cost-history";
import { listInventoryItems } from "@/repositories/inventory-items";
import type { InventoryItem } from "@/types/inventory";
import {
  getPurchaseReceiptDates,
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
 * carries the position its own delta was computed against. These four are the
 * inputs that can move WITHOUT live stock moving.
 */
export interface CountGuard {
  /** Highest ledger row seen for these items — catches a movement that nets to zero. */
  maxSeq: number;
  /** `id:date` per receipt awaiting approval: on the shelf, not in the ledger. */
  pendingPurchases: string[];
  /** `id:date` per waste entry awaiting approval: off the shelf, not in the ledger. */
  pendingWaste: string[];
  /** `id:date` per landed receipt — an edit to `purchased_on` re-dates a movement. */
  receiptDates: string[];
}

export interface CountPositions {
  byItem: Map<string, ItemPosition>;
  /**
   * Purchases dated on the count's own day, landed or not.
   *
   * `occurred_on` is a date, not a timestamp, so whether a delivery was on the
   * shelf when the shelf was counted cannot be derived — only asked.
   */
  sameDayPurchaseIds: string[];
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
      itemsById: new Map(),
      guard: {
        maxSeq: 0,
        pendingPurchases: [],
        pendingWaste: [],
        receiptDates: [],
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
  const purchaseIds = [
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
  const receiptDates: ReceiptDates = await getPurchaseReceiptDates(
    db,
    purchaseIds,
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

  const byItem = new Map<string, ItemPosition>();
  const sameDay = new Set<string>();
  for (const itemId of itemIds) {
    const rows = rowsByItem.get(itemId) ?? [];
    const pending = pendingByItem.get(itemId) ?? [];
    const live = liveByItem.get(itemId) ?? { baseQty: 0, valueFils: 0 };
    const landed = positionAsAt(live, rows, receiptDates, effectiveOn, options);
    byItem.set(itemId, {
      landed,
      expectedBaseQty: expectedBaseQtyAsAt(
        landed,
        pending,
        effectiveOn,
        options,
      ),
      pending: pending.filter((p) => p.effectiveOn <= effectiveOn),
    });
    for (const id of sameDayReceipts(
      rows,
      receiptDates,
      effectiveOn,
      pending,
    )) {
      sameDay.add(id);
    }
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
    pendingPurchases: [
      ...new Set(
        unlanded
          .filter((l) => wanted.has(l.inventoryItemId))
          .map((l) => `${l.purchaseId}:${l.purchasedOn}`),
      ),
    ].sort(),
    pendingWaste: [
      ...new Set(
        unappliedWaste
          .filter((l) => wanted.has(l.inventoryItemId))
          .map((l) => `${l.wasteLogId}:${l.effectiveOn}`),
      ),
    ].sort(),
    receiptDates: [
      ...new Set(
        purchaseIds
          .filter((id) => receiptDates.has(id))
          .map((id) => `${id}:${receiptDates.get(id)}`),
      ),
    ].sort(),
  };

  return {
    byItem,
    sameDayPurchaseIds: [...sameDay],
    itemsById: new Map(planFrom.map((i) => [i.id, i])),
    guard,
  };
}
