/**
 * Retroactive re-costing — replay one item's cost history from a date forward.
 *
 * ## Why this exists
 *
 * An item carries a single mutable pair (stockBaseQty, stockValueFils); the
 * weighted-average unit cost is value/qty, computed on read. There are no dated
 * cost layers, so the average is a point-in-time snapshot mutated in CALL
 * order, not in DATE order.
 *
 * That breaks when a delivery is approved late. Stock lands only when the owner
 * approves a purchase, but POS imports in the meantime already deducted against
 * an item that the system thought was empty — going negative and costing the
 * shortfall at the stale `last_unit_cost_fils`. Those `inventory_usage.cogs_fils`
 * values were never revisited, so the period's COGS stayed wrong and the error
 * then distorted the running average going forward.
 *
 * ## How the replay works
 *
 * Every event that changes (qty, value) is reversible ADDITIVELY from stored
 * data: a receipt adds qty and value, and a consumption row records the exact
 * qtyBase and cogsFils that were applied (which is how voidCount and
 * revertWasteStock already reverse). So the opening state is recoverable
 * without storing it:
 *
 *     opening(D) = current − Σ receipts(≥D) + Σ consumption(≥D)
 *
 * That sum is order-independent, so it does not matter that intra-day order is
 * unknowable. We then fold forward in a defined order, recomputing each
 * consumption's cost at the running average.
 *
 * **Quantity is invariant; only value is corrected.** The caller asserts the
 * replayed final quantity equals the item's stored quantity — that assertion is
 * the single best safety net in the engine.
 *
 * Everything here is pure: no database, no clock. That is what makes the
 * behaviour testable and, crucially, idempotent.
 */

import {
  averageUnitCostFils,
  consumeStockAllowNegative,
  receiveStock,
  type StockState,
} from "./costing";

/**
 * How far back an AUTOMATIC re-cost will reach. An owner-triggered run can pass
 * `force` to go further. This is not a correctness bound — the replay is exact
 * at any depth — it is a blast-radius bound, because there is no period lock in
 * the system and rewriting a quarter of history as a side effect of approving
 * one delivery would be a nasty surprise.
 */
export const RECOST_MAX_LOOKBACK_DAYS = 120;

/**
 * The business date a purchase's stock belongs to.
 *
 * `effectiveOn` is the date the owner says the delivery actually arrived. Rows
 * predating that column fall back to when it landed in the system, and finally
 * to the invoice date. Lives here so the live purchase path and the replay
 * resolve it identically.
 */
export function receiptDateOf(purchase: {
  effectiveOn: string | null;
  receivedOn: string | null;
  purchasedOn: string;
}): string {
  return purchase.effectiveOn ?? purchase.receivedOn ?? purchase.purchasedOn;
}

/** One usage-ledger row participating in a consumption event. */
export interface RecostRow {
  id: string;
  /** Positive = consumed; negative = restored (a count overage). */
  qtyBase: number;
  /** The cost currently stored on the row. */
  cogsFils: number;
  /** Set on the child row of a partial reclassification split. */
  reclassifiedFromId: string | null;
}

/**
 * A single dated event in an item's history.
 *
 * A consumption event groups every ledger row sharing
 * (sourceType, sourceId, inventoryItemId) — one POS import can write a row per
 * product, and a reclassification can split one row into two. They must be
 * costed together, with a single rounding, exactly as the live code does.
 */
export type RecostEvent =
  | {
      kind: "receipt";
      date: string;
      sourceId: string;
      baseQty: number;
      valueFils: number;
    }
  | {
      kind: "pos_import" | "waste" | "count";
      date: string;
      sourceId: string;
      rows: RecostRow[];
    };

/**
 * Order within a day is a CONVENTION, not recoverable history: `occurred_on` is
 * a date, so usage rows are day-granular aggregates with no timestamps.
 *
 *   - Receipts first. Goods arrive during the trading day and are on the shelf
 *     for the sales that day's POS file aggregates. This is also the only order
 *     that fixes the bug: costing consumption first would re-derive the same
 *     stale average and shortfall the replay exists to eliminate.
 *   - Counts last. A physical count is "what is left at the end of the day", so
 *     it must see the day's sales; applying it first would double-count them in
 *     the variance.
 *   - Waste between the two — arbitrary, but it has to be fixed to be
 *     reproducible, and this keeps counts strictly terminal.
 */
const KIND_RANK: Record<RecostEvent["kind"], number> = {
  receipt: 0,
  pos_import: 1,
  waste: 2,
  count: 3,
};

/**
 * Sort events into replay order.
 *
 * Deliberately keyed only on stored, stable data — never `created_at`, which is
 * MUTATION time and moves when editWaste/editCount delete and reinsert rows.
 * If the sort key could change between runs, the replay would not be idempotent.
 */
export function sortEvents(events: RecostEvent[]): RecostEvent[] {
  return [...events].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      a.sourceId.localeCompare(b.sourceId),
  );
}

/** The net quantity a consumption event removed from stock. */
function eventQty(rows: RecostRow[]): number {
  return rows.reduce((sum, r) => sum + r.qtyBase, 0);
}

/**
 * Walk an item's current state backwards over the events being replayed, to
 * recover the state it had before the first of them.
 *
 * Order-independent by construction — it is a plain sum — which is exactly why
 * the unknowable intra-day ordering does not matter here.
 *
 * This is why the receipt reversals in `purchases.ts` must not clamp at zero:
 * an un-land that is not the exact inverse of a land would make this
 * reconstruction wrong.
 */
export function reverseToOpening(
  current: StockState,
  events: RecostEvent[],
): StockState {
  let baseQty = current.baseQty;
  let valueFils = current.valueFils;

  for (const e of events) {
    if (e.kind === "receipt") {
      baseQty -= e.baseQty;
      valueFils -= e.valueFils;
    } else {
      baseQty += eventQty(e.rows);
      valueFils += e.rows.reduce((sum, r) => sum + r.cogsFils, 0);
    }
  }

  return { baseQty, valueFils };
}

/**
 * Split one event's cost back across its ledger rows, in proportion to quantity.
 *
 * One row is designated the remainder holder and takes whatever the rounding
 * left over, so the rows always sum to the event total exactly. The holder must
 * be a pure function of stored data, or two runs would shuffle a fil between
 * rows — totals stable, rows not, which is the least visible kind of
 * non-idempotency.
 *
 *   - A reclassification split: the PARENT holds the remainder. This is
 *     byte-identical to how `loss-adjustments.ts` created the split, so the
 *     proportions survive and reverting the split still reproduces the merged
 *     value exactly.
 *   - Otherwise (a POS import's per-product rows): the last row by id.
 */
export function apportionCogs(
  rows: RecostRow[],
  totalFils: number,
): Map<string, number> {
  const out = new Map<string, number>();
  if (rows.length === 0) return out;
  if (rows.length === 1) {
    out.set(rows[0].id, totalFils);
    return out;
  }

  const totalQty = rows.reduce((s, r) => s + Math.abs(r.qtyBase), 0);
  const parent = rows.find((r) => r.reclassifiedFromId === null);
  const isSplit = rows.some((r) => r.reclassifiedFromId !== null);
  const lastById = [...rows].sort((a, b) => a.id.localeCompare(b.id)).at(-1)!;
  const holder = isSplit && parent ? parent : lastById;

  let assigned = 0;
  for (const r of rows) {
    if (r.id === holder.id) continue;
    const share =
      totalQty === 0
        ? 0
        : Math.round((totalFils * Math.abs(r.qtyBase)) / totalQty);
    out.set(r.id, share);
    assigned += share;
  }
  out.set(holder.id, totalFils - assigned);

  return out;
}

export interface ReplayOptions {
  /**
   * Unit cost for consumption past zero when no positive average is available.
   * Read from the item but NEVER written back — see the note in `replayCosts`.
   */
  seedFallbackFils: number;
  /** The item's default cost, used to value a count against empty stock. */
  defaultCostFils: number;
}

export interface ReplayResult {
  /** Corrected cost per ledger row id. Rows not present were not touched. */
  cogsByRowId: Map<string, number>;
  /** Corrected value per consumption event, keyed `${kind}:${sourceId}`. */
  cogsByEvent: Map<string, number>;
  finalState: StockState;
}

/** Key for the per-event totals a caller needs to sync the value mirrors. */
export function eventKey(kind: RecostEvent["kind"], sourceId: string): string {
  return `${kind}:${sourceId}`;
}

/**
 * Replay the item's history forward, recomputing what each consumption should
 * have cost.
 *
 * The fallback cost for negative stock is carried INSIDE the fold rather than
 * read from (and written back to) the item's `last_unit_cost_fils`. That column
 * is opportunistically refreshed by the live path, so seeding from it and then
 * overwriting it would make a second run seed differently and produce different
 * numbers. Keeping it in the fold makes the whole replay a pure function of
 * stable inputs, which is what buys idempotency.
 */
export function replayCosts(
  opening: StockState,
  events: RecostEvent[],
  options: ReplayOptions,
): ReplayResult {
  const cogsByRowId = new Map<string, number>();
  const cogsByEvent = new Map<string, number>();

  let state = opening;
  // The most recent believable unit cost, used only for consumption past zero.
  let lastPositiveAvg =
    opening.baseQty > 0 && opening.valueFils > 0
      ? averageUnitCostFils(opening)
      : Math.max(0, options.seedFallbackFils);

  for (const event of sortEvents(events)) {
    if (event.kind === "receipt") {
      if (event.baseQty > 0) {
        state = receiveStock(state, event.baseQty, Math.max(0, event.valueFils));
      }
    } else if (event.kind === "count") {
      // The counted quantity is the state the count SET stock to. Rebuild it
      // from the recorded delta: qtyBase was (onHand − counted) at the time.
      //
      // The quantity is kept as historical truth — it was measured against the
      // physical shelf — but the VALUE is recomputed. The owner approved "4
      // bags on the shelf", not a shrinkage amount; that amount was derived by
      // reconcileCount from the average at that instant, which is exactly what
      // this replay is fixing.
      const counted = Math.max(0, state.baseQty - eventQty(event.rows));

      // Deliberately not reconcileCount: the running average can be NEGATIVE
      // here (qty > 0 with value < 0, reachable after a shortfall followed by a
      // small receipt), and a negative unit cost would flip a shrinkage into an
      // apparent gain. `defaultUsageClass` infers shrinkage vs overage from the
      // sign of cogs_fils, so a flip would silently change a row's meaning.
      // Clamping the rate keeps sign(cogs) === sign(qtyBase). Otherwise this is
      // reconcileCount exactly.
      const unitCostFils =
        state.baseQty > 0
          ? Math.max(0, averageUnitCostFils(state))
          : Math.max(0, options.defaultCostFils);
      const newValueFils = Math.round(unitCostFils * counted);
      const varianceFils = newValueFils - state.valueFils;
      state = { baseQty: counted, valueFils: newValueFils };

      // The ledger stores the consumption view: a shortage is positive cost.
      const total = -varianceFils;
      cogsByEvent.set(eventKey(event.kind, event.sourceId), total);
      for (const [id, fils] of apportionCogs(event.rows, total)) {
        cogsByRowId.set(id, fils);
      }
    } else {
      const qty = eventQty(event.rows);
      if (qty <= 0) {
        // Nothing consumed (or a data oddity) — leave the rows exactly as they
        // are rather than inventing a cost for them.
        for (const r of event.rows) cogsByRowId.set(r.id, r.cogsFils);
        cogsByEvent.set(
          eventKey(event.kind, event.sourceId),
          event.rows.reduce((s, r) => s + r.cogsFils, 0),
        );
        continue;
      }

      const { state: next, cogsFils } = consumeStockAllowNegative(
        state,
        qty,
        lastPositiveAvg,
      );
      state = next;

      cogsByEvent.set(eventKey(event.kind, event.sourceId), cogsFils);
      for (const [id, fils] of apportionCogs(event.rows, cogsFils)) {
        cogsByRowId.set(id, fils);
      }
    }

    if (state.baseQty > 0 && state.valueFils > 0) {
      lastPositiveAvg = averageUnitCostFils(state);
    }
  }

  return { cogsByRowId, cogsByEvent, finalState: state };
}
