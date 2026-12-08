import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  WasteLog,
  WasteLogWithDetails,
  UsageClass,
} from "@/types/inventory";
import type {
  WasteLogCreateInput,
  WasteLogBatchCreateInput,
  WasteEditInput,
} from "@/lib/validators/waste";
import {
  insertWasteLog,
  listWasteLogs,
  listPendingWasteLogs,
  listWorkerTodayWaste,
  getWasteLog,
  getWasteLogWithDetails,
  updateWasteStatus,
  updateWasteLogFields,
  deleteWasteLog,
} from "@/repositories/waste";
import { getInventoryItem, adjustStock } from "@/repositories/inventory-items";
import {
  insertUsageRows,
  listUsageBySource,
  deleteUsageBySource,
} from "@/repositories/inventory-usage";
import { listInventoryItemsOps } from "@/repositories/worker-inventory";
import {
  consumeStockAllowNegative,
  stockToBaseQty,
} from "@/lib/calculations/costing";
import { fallbackUnitCostFils } from "@/services/inventory-costing";
import { todayInBahrain } from "@/lib/dates";
import {
  assertCountImpactConfirmed,
  describeCountImpact,
  type CountImpactConfirmation,
} from "./count-impact";

/**
 * Worker logs waste. The quantity arrives in the item's stock unit and is
 * converted to base units here (workers read the cost-free ops view). The entry
 * is created as needs_review; inventory is NOT touched until the owner approves.
 */
export async function logWaste(
  db: SupabaseClient,
  input: WasteLogCreateInput,
  createdBy: string,
): Promise<WasteLog> {
  const items = await listInventoryItemsOps(db);
  const item = items.find((i) => i.id === input.inventoryItemId);
  if (!item) throw new Error("Inventory item not found");

  const baseQty = stockToBaseQty(input.stockQty, item.basePerStock);

  return insertWasteLog(db, {
    inventoryItemId: input.inventoryItemId,
    baseQty,
    reason: input.reason,
    notes: input.notes,
    effectiveOn: input.effectiveOn ?? todayInBahrain(),
    createdBy,
  });
}

/**
 * Worker logs several wasted items at once. Each line is validated and stored as
 * its own waste_log row (status needs_review); inventory is not touched until the
 * owner approves each one. Item lookups are shared so the ops view is read once.
 */
export async function logWasteBatch(
  db: SupabaseClient,
  input: WasteLogBatchCreateInput,
  createdBy: string,
): Promise<WasteLog[]> {
  const items = await listInventoryItemsOps(db);
  const itemMap = new Map(items.map((i) => [i.id, i]));

  const created: WasteLog[] = [];
  for (const line of input.items) {
    const item = itemMap.get(line.inventoryItemId);
    if (!item) throw new Error("Inventory item not found");

    const baseQty = stockToBaseQty(line.stockQty, item.basePerStock);
    const log = await insertWasteLog(db, {
      inventoryItemId: line.inventoryItemId,
      baseQty,
      reason: line.reason,
      notes: line.notes,
      effectiveOn: line.effectiveOn ?? todayInBahrain(),
      createdBy,
    });
    created.push(log);
  }

  return created;
}

export async function getAllWaste(
  db: SupabaseClient,
): Promise<WasteLogWithDetails[]> {
  return listWasteLogs(db);
}

export async function getPendingWaste(
  db: SupabaseClient,
): Promise<WasteLogWithDetails[]> {
  return listPendingWasteLogs(db);
}

export async function getWorkerTodayWaste(
  db: SupabaseClient,
  userId: string,
): Promise<WasteLog[]> {
  return listWorkerTodayWaste(db, userId);
}

export async function deleteOwnWaste(
  db: SupabaseClient,
  logId: string,
  userId: string,
): Promise<void> {
  const log = await getWasteLog(db, logId);
  if (!log) throw new Error("Waste log not found");
  if (log.createdBy !== userId) {
    throw new Error("You can only delete your own logs");
  }
  if (log.status !== "needs_review") {
    throw new Error("Can only delete pending logs");
  }

  /*
   * A stock count the owner has already approved may have been measured against
   * a shelf this loss had left, in which case deleting it leaves that count's
   * stock overstated. The owner gets the figures and decides; a worker cannot
   * be shown them (workers see no financial data) and cannot re-run a count, so
   * the entry stays and they are told who can remove it.
   *
   * The only restriction this adds, and it is narrow: a worker's own pending
   * entry from before an approved count. Everything else still deletes.
   */
  const impact = await describeCountImpact(db, "waste", logId, {
    action: "remove",
  });
  if (impact.counts.length > 0) {
    throw new Error(
      "A stock count already approved by the owner includes this entry — ask " +
        "the owner to remove it.",
    );
  }

  await deleteWasteLog(db, logId);
}

/**
 * Owner reviews a waste entry. Approving consumes the FULL wasted quantity from
 * inventory at weighted-average cost and records the consumed value as the
 * loss — the waste already happened in the real world, so if the system's
 * on-hand number is behind, the stock goes negative rather than the loss being
 * understated (negative items raise an owner alert). Rejecting voids the entry
 * with no inventory change.
 */
export async function reviewWaste(
  db: SupabaseClient,
  id: string,
  action: "approve" | "reject",
  reviewedBy: string,
  confirmation: CountImpactConfirmation = {},
): Promise<void> {
  const log = await getWasteLog(db, id);
  if (!log) throw new Error("Waste log not found");
  if (log.status !== "needs_review") {
    throw new Error("Log is not pending review");
  }

  if (action === "reject") {
    /*
     * An approved count may have been measured against a shelf this loss had
     * already left: the stock was gone when the worker counted, so the count
     * folded the pending entry in and booked no variance for it. Rejecting the
     * entry then leaves that count's stock overstated by the wasted quantity.
     */
    await assertCountImpactConfirmed(
      db,
      "waste",
      id,
      { action: "remove" },
      confirmation,
    );
    await updateWasteStatus(db, id, "voided", reviewedBy, 0);
    return;
  }

  await applyWasteConsumption(db, log, reviewedBy);
}

/**
 * Consume an approved entry's quantity from stock and record the loss.
 *
 * The waste already happened in the real world, so if the system's on-hand is
 * behind, stock goes negative rather than the loss being understated. The
 * ledger row is dated by the entry's business date, not the day this runs.
 *
 * `usageClass` is a parameter because re-applying after an edit must preserve
 * a reclassification the owner already made — correcting a quantity should not
 * silently turn "used internally" back into "wasted".
 *
 * Shared by the approval path and the approved-entry editor.
 */
async function applyWasteConsumption(
  db: SupabaseClient,
  log: WasteLog,
  reviewedBy: string,
  usageClass: UsageClass = "wasted",
): Promise<void> {
  const item = await getInventoryItem(db, log.inventoryItemId);
  if (!item) throw new Error("Inventory item not found");

  const { state, cogsFils } = consumeStockAllowNegative(
    { baseQty: item.stockBaseQty, valueFils: item.stockValueFils },
    log.baseQty,
    fallbackUnitCostFils(item),
  );
  // The business date the loss belongs to, shared by the stock movement and
  // the usage row below so the two never disagree about which month it hit.
  const occurredOn = log.effectiveOn ?? todayInBahrain();

  await adjustStock(db, item.id, state.baseQty, state.valueFils, {
    sourceType: "waste",
    sourceId: log.id,
    occurredOn,
    qtyBefore: item.stockBaseQty,
    valueBeforeFils: item.stockValueFils,
  });

  await updateWasteStatus(
    db,
    log.id,
    "approved",
    reviewedBy,
    cogsFils,
    log.baseQty,
  );

  // Record the loss in the usage ledger so waste shows up in COGS/loss
  // reports; consumed_base_qty on the log makes a later owner void exact.
  await insertUsageRows(db, [
    {
      // The business date the loss belongs to, not the day it was approved.
      occurredOn,
      sourceType: "waste",
      sourceId: log.id,
      usageClass,
      inventoryItemId: item.id,
      qtyBase: log.baseQty,
      cogsFils,
    },
  ]);
}

/**
 * Undo an approved entry's stock effects from its ledger rows and clear them.
 * Additive from the exact deltas applied at approval, so it is correct even if
 * stock moved — or went negative — since.
 */
async function revertWasteStock(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const rows = await listUsageBySource(db, "waste", id);
  if (rows.length === 0) {
    throw new Error(
      "This entry has no usage record to reverse — adjust the item's stock with a count instead",
    );
  }

  for (const row of rows) {
    const item = await getInventoryItem(db, row.inventoryItemId);
    if (!item) continue;
    await adjustStock(
      db,
      item.id,
      item.stockBaseQty + row.qtyBase,
      item.stockValueFils + row.cogsFils,
      {
        sourceType: "waste",
        sourceId: id,
        // The row's own business date, so reverting a loss booked to last
        // month removes it from last month rather than crediting this one.
        occurredOn: row.occurredOn,
        qtyBefore: item.stockBaseQty,
        valueBeforeFils: item.stockValueFils,
        note: "waste reversed",
      },
    );
  }

  /*
   * The usage rows go; the cost-history rows do NOT.
   *
   * Different contracts. `inventory_usage` is a COGS ledger keyed by source,
   * and reports filter on it, so a reversed loss must stop appearing. Cost
   * history is a positional CHAIN: each row records the position it left, so
   * deleting a row in the middle would leave every later row's `qty_after`
   * following from a movement that is no longer there, and the running average
   * would never reconcile again. The reversal is appended above instead, which
   * is also the truthful account — the stock really did move twice.
   */
  await deleteUsageBySource(db, "waste", id);
}

/**
 * Owner corrects a waste entry after a mis-entry — a wrong quantity, the wrong
 * reason, or a loss booked to the wrong month.
 *
 * - Pending: only the stored values change; stock is untouched until approval.
 * - Approved: the entry's stock effects are reverted from its ledger rows, the
 *   entry is updated, and the consumption is re-applied — so stock and the
 *   recorded loss both follow the correction. Any reclassification the owner
 *   made survives, because the existing rows' class is captured first.
 */
export async function editWaste(
  db: SupabaseClient,
  id: string,
  input: WasteEditInput,
  reviewedBy: string,
  confirmation: CountImpactConfirmation = {},
): Promise<void> {
  const log = await getWasteLog(db, id);
  if (!log) throw new Error("Waste log not found");
  if (log.status !== "needs_review" && log.status !== "approved") {
    throw new Error("Only pending or approved waste can be edited");
  }

  let baseQty: number | undefined;
  if (input.stockQty !== undefined) {
    const items = await listInventoryItemsOps(db);
    const item = items.find((i) => i.id === log.inventoryItemId);
    if (!item) throw new Error("Inventory item not found");
    baseQty = stockToBaseQty(input.stockQty, item.basePerStock);
  }

  /*
   * Re-sizing or re-dating a PENDING entry moves the shelf an approved count
   * was measured against. A no-op for an approved entry, whose quantity is in
   * the ledger where the count read it like any other movement. Checked before
   * anything is written.
   */
  await assertCountImpactConfirmed(
    db,
    "waste",
    id,
    {
      action: "edit",
      baseQtyByItem: new Map([[log.inventoryItemId, baseQty ?? log.baseQty]]),
      effectiveOn: input.effectiveOn,
    },
    confirmation,
  );

  if (log.status === "needs_review") {
    await updateWasteLogFields(db, id, {
      baseQty,
      reason: input.reason,
      notes: input.notes,
      effectiveOn: input.effectiveOn,
    });
    return;
  }

  // Preserve an existing reclassification across the re-apply.
  const existing = await listUsageBySource(db, "waste", id);
  const usageClass = existing[0]?.usageClass ?? "wasted";

  await revertWasteStock(db, id);
  await updateWasteLogFields(db, id, {
    baseQty,
    reason: input.reason,
    notes: input.notes,
    effectiveOn: input.effectiveOn,
  });

  const updated = await getWasteLog(db, id);
  if (!updated) throw new Error("Waste log not found");
  await applyWasteConsumption(db, updated, reviewedBy, usageClass);
}

/** One waste log with item + submitter details, for the owner detail page. */
export async function getWasteDetails(
  db: SupabaseClient,
  id: string,
): Promise<WasteLogWithDetails | null> {
  return getWasteLogWithDetails(db, id);
}

/**
 * Owner voids an APPROVED waste entry (a mistaken approval). The stock and
 * value it consumed are restored exactly from the entry's usage-ledger rows
 * (additive, so it is correct even if stock moved — or went negative — since),
 * the ledger rows are removed so reports no longer count the loss, and the
 * entry is kept as a voided audit record.
 *
 * Entries approved before consumption tracking restore the logged quantity at
 * the recorded loss value — the best information that exists for them.
 */
export async function voidApprovedWaste(
  db: SupabaseClient,
  id: string,
  reviewedBy: string,
): Promise<void> {
  const log = await getWasteLog(db, id);
  if (!log) throw new Error("Waste log not found");
  if (log.status !== "approved") {
    throw new Error("Only approved waste can be voided");
  }

  await revertWasteStock(db, id);
  await updateWasteStatus(db, id, "voided", reviewedBy, log.valueFils);
}
