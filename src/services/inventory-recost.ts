/**
 * Retroactive re-costing — orchestration.
 *
 * The arithmetic lives in `src/lib/calculations/recost.ts` and is pure. This
 * file only loads the events, calls the replay, and writes back what changed.
 *
 * See the header of that file for why the replay is correct. The short version:
 * a delivery approved late lands its stock on the approval day, so every sale
 * in between was costed as if the goods were not on the shelf. Setting the real
 * delivery date fixes the future; re-costing fixes the days already recorded.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getInventoryItem,
  adjustStock,
} from "@/repositories/inventory-items";
import {
  listUsageForItemFrom,
  updateUsageRow,
} from "@/repositories/inventory-usage";
import {
  listApprovedReceiptsForItemFrom,
  type ItemReceipt,
} from "@/repositories/purchases";
import { updateWasteValue } from "@/repositories/waste";
import {
  getInventoryCountItems,
  updateInventoryCountItemValue,
} from "@/repositories/inventory-counts";
import {
  insertRecostRun,
  completeRecostRun,
  failRecostRun,
  listOpenRecostRunsForItem,
} from "@/repositories/recost-runs";
import {
  RECOST_MAX_LOOKBACK_DAYS,
  eventKey,
  replayCosts,
  reverseToOpening,
  type RecostEvent,
  type RecostRow,
} from "@/lib/calculations/recost";
import type { StockState } from "@/lib/calculations/costing";
import type { InventoryUsage } from "@/types/inventory";
import { addDays, todayInBahrain } from "@/lib/dates";

export interface RecostOptions {
  /** Who asked for it, for the audit trail. */
  triggeredBy?: string | null;
  /** What asked for it: 'purchase_approve', 'purchase_edit', 'owner', … */
  triggerSource?: string | null;
  triggerId?: string | null;
  /**
   * Reach further back than `RECOST_MAX_LOOKBACK_DAYS`. Only ever set by an
   * explicit owner action — never by an automatic trigger, which must not
   * rewrite a quarter of history as a side effect of approving one delivery.
   */
  force?: boolean;
}

export interface RecostResult {
  /** False when there was nothing on or after `fromDate` to replay. */
  ran: boolean;
  /** Ledger rows whose cost actually changed. */
  rowsTouched: number;
  /** Total COGS movement across those rows, in fils. Signed. */
  cogsDeltaFils: number;
  /** The item's stock value before and after. */
  valueBeforeFils: number;
  valueAfterFils: number;
  skippedReason?: "no_events" | "too_far_back" | "run_in_progress";
}

const NOOP = (reason: RecostResult["skippedReason"]): RecostResult => ({
  ran: false,
  rowsTouched: 0,
  cogsDeltaFils: 0,
  valueBeforeFils: 0,
  valueAfterFils: 0,
  skippedReason: reason,
});

/** Whole days between two calendar dates (b − a). */
function daysApart(a: string, b: string): number {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

/**
 * Group usage rows into events.
 *
 * One POS import writes a row per product, and a partial reclassification
 * splits a row in two. Rows sharing (sourceType, sourceId) for this item are
 * one physical consumption and must be costed together with a single rounding,
 * exactly as the live code does — then apportioned back across the rows.
 */
function toEvents(usage: InventoryUsage[], receipts: ItemReceipt[]): RecostEvent[] {
  const grouped = new Map<string, { kind: RecostEvent["kind"]; sourceId: string; date: string; rows: RecostRow[] }>();

  for (const u of usage) {
    const key = eventKey(u.sourceType, u.sourceId);
    const group = grouped.get(key) ?? {
      kind: u.sourceType,
      sourceId: u.sourceId,
      date: u.occurredOn,
      rows: [],
    };
    group.rows.push({
      id: u.id,
      qtyBase: u.qtyBase,
      cogsFils: u.cogsFils,
      reclassifiedFromId: u.reclassifiedFromId,
    });
    // Rows of one event share a date; the earliest wins if data ever disagrees.
    if (u.occurredOn < group.date) group.date = u.occurredOn;
    grouped.set(key, group);
  }

  const events: RecostEvent[] = [...grouped.values()].map((g) => ({
    kind: g.kind as "pos_import" | "waste" | "count",
    date: g.date,
    sourceId: g.sourceId,
    rows: g.rows,
  }));

  for (const r of receipts) {
    events.push({
      kind: "receipt",
      date: r.date,
      sourceId: r.purchaseId,
      baseQty: r.baseQty,
      valueFils: r.valueFils,
    });
  }

  return events;
}

/**
 * Replay and correct one item's cost history from `fromDate` forward.
 *
 * Writes only `inventory_usage.cogs_fils`, the item's `stock_value_fils`, and
 * the two denormalised copies of that cost (`waste_logs.value_fils` and
 * `inventory_count_items.value_fils`, the latter being what the Count Report
 * actually reads). Quantities, dates, usage classes and product attribution are
 * never touched.
 */
export async function recostItemFrom(
  db: SupabaseClient,
  inventoryItemId: string,
  fromDate: string,
  options: RecostOptions = {},
): Promise<RecostResult> {
  const item = await getInventoryItem(db, inventoryItemId);
  if (!item) return NOOP("no_events");

  // An unfinished run means the ledger and the item's value may already be out
  // of step, which would make the reconstruction below wrong. Refuse rather
  // than compound it; the owner gets an alert and can re-run.
  const open = await listOpenRecostRunsForItem(db, inventoryItemId);
  if (open.length > 0) return NOOP("run_in_progress");

  if (
    !options.force &&
    daysApart(fromDate, todayInBahrain()) > RECOST_MAX_LOOKBACK_DAYS
  ) {
    return NOOP("too_far_back");
  }

  const [usage, receipts] = await Promise.all([
    listUsageForItemFrom(db, inventoryItemId, fromDate),
    listApprovedReceiptsForItemFrom(db, inventoryItemId, fromDate),
  ]);

  const events = toEvents(usage, receipts);
  if (events.length === 0) return NOOP("no_events");

  const current: StockState = {
    baseQty: item.stockBaseQty,
    valueFils: item.stockValueFils,
  };
  const opening = reverseToOpening(current, events);

  const run = await insertRecostRun(db, {
    inventoryItemId,
    fromDate,
    openingBaseQty: opening.baseQty,
    openingValueFils: opening.valueFils,
    triggerSource: options.triggerSource ?? null,
    triggerId: options.triggerId ?? null,
    triggeredBy: options.triggeredBy ?? null,
  });

  try {
    const { cogsByRowId, cogsByEvent, finalState } = replayCosts(
      opening,
      events,
      {
        seedFallbackFils: item.lastUnitCostFils ?? item.defaultCostFils ?? 0,
        defaultCostFils: item.defaultCostFils ?? 0,
      },
    );

    // The replay must never invent or destroy stock. If it did, something in
    // the reconstruction is wrong and writing the result would corrupt the
    // item — stop instead.
    if (Math.abs(finalState.baseQty - current.baseQty) > 1e-9) {
      throw new Error(
        `Re-cost would change quantity from ${current.baseQty} to ${finalState.baseQty}`,
      );
    }

    let rowsTouched = 0;
    let cogsDeltaFils = 0;
    for (const u of usage) {
      const next = cogsByRowId.get(u.id);
      if (next === undefined || next === u.cogsFils) continue;
      await updateUsageRow(db, u.id, { cogsFils: next });
      cogsDeltaFils += next - u.cogsFils;
      rowsTouched += 1;
    }

    if (rowsTouched > 0) {
      await syncValueMirrors(db, inventoryItemId, events, cogsByEvent);
      await adjustStock(
        db,
        inventoryItemId,
        finalState.baseQty,
        finalState.valueFils,
      );
    }

    await completeRecostRun(db, run.id, rowsTouched);

    return {
      ran: true,
      rowsTouched,
      cogsDeltaFils,
      valueBeforeFils: current.valueFils,
      valueAfterFils: rowsTouched > 0 ? finalState.valueFils : current.valueFils,
    };
  } catch (err) {
    await failRecostRun(db, run.id, (err as Error).message);
    throw err;
  }
}

/**
 * Keep the two denormalised copies of a corrected cost in step.
 *
 * `waste_logs.value_fils` drives the waste list and detail pages, and
 * `inventory_count_items.value_fils` is what the Count Report reads — not the
 * ledger. Leaving them stale would make the Count Report disagree with Losses
 * about the same count.
 */
async function syncValueMirrors(
  db: SupabaseClient,
  inventoryItemId: string,
  events: RecostEvent[],
  cogsByEvent: Map<string, number>,
): Promise<void> {
  for (const event of events) {
    if (event.kind === "receipt") continue;
    const value = cogsByEvent.get(eventKey(event.kind, event.sourceId));
    if (value === undefined) continue;

    if (event.kind === "waste") {
      await updateWasteValue(db, event.sourceId, value);
    } else if (event.kind === "count") {
      const lines = await getInventoryCountItems(db, event.sourceId);
      const line = lines.find((l) => l.inventoryItemId === inventoryItemId);
      // The count stores the variance from ITS point of view (a shortage is
      // negative there); the ledger stores the consumption view.
      if (line) await updateInventoryCountItemValue(db, line.id, -value);
    }
  }
}

/**
 * Re-cost every item touched by a receipt, after all of its lines have landed.
 *
 * Never called per line mid-loop: a multi-line purchase must not replay against
 * a half-landed state. A failure here must NOT fail the caller — the stock has
 * already landed and there is nothing to roll back, so the run is marked failed
 * and surfaces as an owner alert instead.
 */
export async function recostAfterReceipt(
  db: SupabaseClient,
  lines: { inventoryItemId: string }[],
  fromDate: string,
  options: RecostOptions = {},
): Promise<void> {
  // Nothing to correct if the goods landed on or after everything else.
  if (fromDate >= todayInBahrain()) return;

  const itemIds = [...new Set(lines.map((l) => l.inventoryItemId))];
  for (const itemId of itemIds) {
    try {
      await recostItemFrom(db, itemId, fromDate, {
        triggerSource: "purchase",
        ...options,
      });
    } catch {
      // Swallowed deliberately — see the doc comment. The failed run row is
      // the record, and `alerts.ts` turns it into an owner alert.
    }
  }
}

/** The earliest of two dates — used when a receipt date moves backwards. */
export function earliestDate(a: string, b: string): string {
  return a < b ? a : b;
}

export { RECOST_MAX_LOOKBACK_DAYS, addDays };
