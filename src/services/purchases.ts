import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  Purchase,
  PurchaseItem,
  PurchaseWithSubmitter,
  ReviewStatus,
} from "@/types/inventory";
import type {
  PurchaseCreateInput,
  PurchaseApproveInput,
  PurchaseOrderCreateInput,
  PurchaseReceiveInput,
  WorkerPurchaseCreateInput,
} from "@/lib/validators/inventory";
import {
  insertPurchase,
  insertPurchaseItems,
  listPurchases,
  listPendingPurchases,
  getPurchase,
  getPurchaseItems,
  voidPurchase,
  approvePurchaseRecord,
  updatePurchaseItemCost,
  updatePurchaseItemReceived,
  updatePurchaseStatus,
  deletePurchaseItems,
  updatePurchaseHeader,
} from "@/repositories/purchases";
import { getInventoryItem, adjustStock } from "@/repositories/inventory-items";
import { listInventoryItemsOps } from "@/repositories/worker-inventory";
import { getPurchaseItemsOps } from "@/repositories/worker-purchases";
import {
  insertCashMovement,
  deleteCashMovementsBySource,
} from "@/repositories/cash-movements";
import { purchaseToBaseQty, receiveStock } from "@/lib/calculations/costing";
import { receiptDateOf } from "@/lib/calculations/recost";
import { recostAfterReceipt, earliestDate } from "@/services/inventory-recost";
import { todayInBahrain } from "@/lib/dates";

const today = () => todayInBahrain();

export async function getAllPurchases(
  db: SupabaseClient,
): Promise<Purchase[]> {
  return listPurchases(db);
}

export async function getPurchaseWithItems(
  db: SupabaseClient,
  id: string,
): Promise<{ purchase: Purchase; items: PurchaseItem[] } | null> {
  const purchase = await getPurchase(db, id);
  if (!purchase) return null;
  const items = await getPurchaseItems(db, id);
  return { purchase, items };
}

/**
 * Add received stock to an item at a given value (weighted-average cost falls
 * out automatically).
 */
async function landStock(
  db: SupabaseClient,
  inventoryItemId: string,
  baseQty: number,
  valueFils: number,
): Promise<void> {
  const item = await getInventoryItem(db, inventoryItemId);
  if (!item) return;
  const next = receiveStock(
    { baseQty: item.stockBaseQty, valueFils: item.stockValueFils },
    baseQty,
    valueFils,
  );
  // Refresh the fallback unit cost while a clean average exists — it's what
  // consumption past zero gets costed at if stock later runs negative.
  const lastUnitCostFils =
    next.baseQty > 0 && next.valueFils > 0
      ? next.valueFils / next.baseQty
      : undefined;
  await adjustStock(db, item.id, next.baseQty, next.valueFils, lastUnitCostFils);
}

/** Post the register/bank cash-out for a purchase payment. */
async function postPurchasePayment(
  db: SupabaseClient,
  purchaseId: string,
  paidMethod: "cash" | "bank",
  amountFils: number,
  occurredOn: string,
  createdBy: string,
): Promise<void> {
  if (amountFils <= 0) return;
  await insertCashMovement(db, {
    direction: "out",
    reason: "Purchase payment",
    amountFils,
    method: paidMethod === "cash" ? "Cash" : "Bank transfer",
    occurredOn,
    affectsPl: false,
    account: paidMethod === "cash" ? "register" : "bank",
    sourceType: "purchase_payment",
    sourceId: purchaseId,
    createdBy,
  });
}

/**
 * Owner one-shot: order + receive + (optionally) pay, all at once. Creates an
 * 'approved' purchase, lands stock immediately, and — when paid — posts the
 * cash-out the moment the money leaves.
 *
 * When status is 'needs_review' it behaves as a plain submission (no stock).
 */
export async function recordPurchase(
  db: SupabaseClient,
  input: PurchaseCreateInput,
  createdBy: string,
  status: ReviewStatus = "approved",
): Promise<{ purchase: Purchase; items: PurchaseItem[] }> {
  const itemDetails = await Promise.all(
    input.items.map(async (line) => {
      const item = await getInventoryItem(db, line.inventoryItemId);
      if (!item) {
        throw new Error(`Inventory item ${line.inventoryItemId} not found`);
      }
      const baseQty = purchaseToBaseQty(
        line.purchaseQty,
        item.unitsPerPurchase,
        item.basePerStock,
      );
      const lineTotalFils = Math.round(line.purchaseQty * line.unitCostFils);
      return { item, baseQty, lineTotalFils, line };
    }),
  );

  const totalFils = itemDetails.reduce((sum, d) => sum + d.lineTotalFils, 0);
  const purchasedOn = input.purchasedOn ?? today();
  const paying = status === "approved" && input.isPaid && !!input.paidMethod;

  const purchase = await insertPurchase(db, {
    supplierId: input.supplierId ?? null,
    purchasedOn,
    isPaid: input.isPaid,
    paidMethod: paying ? input.paidMethod : null,
    paidOn: paying ? purchasedOn : null,
    dueDate: input.dueDate ?? null,
    totalFils,
    createdBy,
    status,
    receivedOn: status === "approved" ? purchasedOn : null,
    effectiveOn:
      status === "approved" ? (input.effectiveOn ?? purchasedOn) : null,
  });

  const items = await insertPurchaseItems(
    db,
    itemDetails.map((d) => ({
      purchaseId: purchase.id,
      inventoryItemId: d.line.inventoryItemId,
      purchaseQty: d.line.purchaseQty,
      baseQty: d.baseQty,
      unitCostFils: d.line.unitCostFils,
      lineTotalFils: d.lineTotalFils,
      expiryDate: d.line.expiryDate ?? null,
    })),
  );

  if (status === "approved") {
    for (const d of itemDetails) {
      await landStock(db, d.item.id, d.baseQty, d.lineTotalFils);
    }
    if (paying && input.paidMethod) {
      await postPurchasePayment(
        db,
        purchase.id,
        input.paidMethod,
        totalFils,
        purchasedOn,
        createdBy,
      );
    }
  }

  return { purchase, items };
}

/**
 * Log an order (owner). No stock, no cash, no review gate — it becomes an
 * 'ordered' purchase everyone can see as incoming. Expected cost is optional.
 */
export async function orderPurchase(
  db: SupabaseClient,
  input: PurchaseOrderCreateInput,
  createdBy: string,
): Promise<{ purchase: Purchase; items: PurchaseItem[] }> {
  const itemDetails = await Promise.all(
    input.items.map(async (line) => {
      const item = await getInventoryItem(db, line.inventoryItemId);
      if (!item) {
        throw new Error(`Inventory item ${line.inventoryItemId} not found`);
      }
      const baseQty = purchaseToBaseQty(
        line.purchaseQty,
        item.unitsPerPurchase,
        item.basePerStock,
      );
      const lineTotalFils = Math.round(line.purchaseQty * line.unitCostFils);
      return { baseQty, lineTotalFils, line };
    }),
  );

  const totalFils = itemDetails.reduce((sum, d) => sum + d.lineTotalFils, 0);

  const purchase = await insertPurchase(db, {
    supplierId: input.supplierId ?? null,
    purchasedOn: input.purchasedOn ?? today(),
    isPaid: false,
    dueDate: null,
    totalFils,
    createdBy,
    status: "ordered",
  });

  const items = await insertPurchaseItems(
    db,
    itemDetails.map((d) => ({
      purchaseId: purchase.id,
      inventoryItemId: d.line.inventoryItemId,
      purchaseQty: d.line.purchaseQty,
      baseQty: d.baseQty,
      unitCostFils: d.line.unitCostFils,
      lineTotalFils: d.lineTotalFils,
      expiryDate: d.line.expiryDate ?? null,
    })),
  );

  return { purchase, items };
}

/**
 * Log an order (worker). Same 'ordered' state, but the item lookup uses the
 * cost-free operational view and no cost is ever recorded — the owner sets cost
 * when the goods are received and approved.
 */
export async function orderWorkerPurchase(
  db: SupabaseClient,
  input: PurchaseOrderCreateInput,
  createdBy: string,
): Promise<{ purchase: Purchase; items: PurchaseItem[] }> {
  const allItems = await listInventoryItemsOps(db);
  const itemMap = new Map(allItems.map((i) => [i.id, i]));

  const itemDetails = input.items.map((line) => {
    const item = itemMap.get(line.inventoryItemId);
    if (!item) {
      throw new Error(`Inventory item ${line.inventoryItemId} not found`);
    }
    const baseQty = purchaseToBaseQty(
      line.purchaseQty,
      item.unitsPerPurchase,
      item.basePerStock,
    );
    return { baseQty, line };
  });

  const purchase = await insertPurchase(db, {
    supplierId: input.supplierId ?? null,
    purchasedOn: input.purchasedOn ?? today(),
    isPaid: false,
    dueDate: null,
    totalFils: 0,
    createdBy,
    status: "ordered",
  });

  const items = await insertPurchaseItems(
    db,
    itemDetails.map((d) => ({
      purchaseId: purchase.id,
      inventoryItemId: d.line.inventoryItemId,
      purchaseQty: d.line.purchaseQty,
      baseQty: d.baseQty,
      unitCostFils: 0,
      lineTotalFils: 0,
      expiryDate: d.line.expiryDate ?? null,
    })),
  );

  return { purchase, items };
}

/**
 * Owner receives an existing order (auto-approve): the actual quantity
 * overwrites the draft and stock lands immediately.
 *
 * If the order was already paid (prepay), the paid amount is final
 * (assume-equal): line value is kept, only the received quantity updates, and
 * no new payment is posted. Otherwise the owner-entered unit costs value the
 * stock and the purchase becomes a payable until paid.
 */
export async function receivePurchaseByOwner(
  db: SupabaseClient,
  purchaseId: string,
  input: PurchaseReceiveInput,
  _reviewedBy: string,
): Promise<void> {
  const existing = await getPurchaseWithItems(db, purchaseId);
  if (!existing) throw new Error("Purchase not found");
  if (existing.purchase.status !== "ordered") {
    throw new Error("Only an open order can be received");
  }
  const prepaid = existing.purchase.paidOn !== null;

  let totalFils = 0;
  for (const entry of input.items) {
    const pi = existing.items.find((i) => i.id === entry.purchaseItemId);
    if (!pi) throw new Error(`Purchase item ${entry.purchaseItemId} not found`);

    const item = await getInventoryItem(db, pi.inventoryItemId);
    if (!item) continue;
    const baseQty = purchaseToBaseQty(
      entry.purchaseQty,
      item.unitsPerPurchase,
      item.basePerStock,
    );

    if (prepaid) {
      // Value is locked to what was paid; only the quantity is actual.
      totalFils += pi.lineTotalFils;
      await updatePurchaseItemReceived(db, pi.id, {
        purchaseQty: entry.purchaseQty,
        baseQty,
        expiryDate: entry.expiryDate ?? pi.expiryDate,
      });
      await landStock(db, item.id, baseQty, pi.lineTotalFils);
    } else {
      const unitCostFils = entry.unitCostFils ?? pi.unitCostFils;
      const lineTotalFils = Math.round(entry.purchaseQty * unitCostFils);
      totalFils += lineTotalFils;
      await updatePurchaseItemReceived(db, pi.id, {
        purchaseQty: entry.purchaseQty,
        baseQty,
        unitCostFils,
        lineTotalFils,
        expiryDate: entry.expiryDate ?? pi.expiryDate,
      });
      await landStock(db, item.id, baseQty, lineTotalFils);
    }
  }

  // Received today unless the owner says the delivery actually arrived earlier.
  const effectiveOn = input.effectiveOn ?? today();
  await approvePurchaseRecord(db, purchaseId, totalFils, today(), effectiveOn);
  await recostAfterReceipt(db, existing.items, effectiveOn);
}

/**
 * Worker receives an existing order: the actual quantity overwrites the draft
 * and the order moves to needs_review. No stock and no cash change — the owner
 * approves (and enters cost) exactly like any other worker receipt.
 */
export async function receivePurchaseByWorker(
  db: SupabaseClient,
  purchaseId: string,
  input: PurchaseReceiveInput,
  _receivedBy: string,
): Promise<void> {
  const lines = await getPurchaseItemsOps(db, purchaseId);
  if (lines.length === 0) throw new Error("Order not found");

  const allItems = await listInventoryItemsOps(db);
  const itemMap = new Map(allItems.map((i) => [i.id, i]));
  const lineMap = new Map(lines.map((l) => [l.id, l]));

  // Update quantities first, while the purchase is still 'ordered' (the RLS
  // policy that lets a worker edit the lines requires that), then flip status.
  for (const entry of input.items) {
    const line = lineMap.get(entry.purchaseItemId);
    if (!line) throw new Error(`Purchase item ${entry.purchaseItemId} not found`);
    const item = itemMap.get(line.inventoryItemId);
    if (!item) continue;
    const baseQty = purchaseToBaseQty(
      entry.purchaseQty,
      item.unitsPerPurchase,
      item.basePerStock,
    );
    if (item.expiry === "required" && !(entry.expiryDate ?? line.expiryDate)) {
      throw new Error(`${item.name} needs an expiry date.`);
    }
    await updatePurchaseItemReceived(db, line.id, {
      purchaseQty: entry.purchaseQty,
      baseQty,
      expiryDate: entry.expiryDate ?? line.expiryDate,
    });
  }

  await updatePurchaseStatus(db, purchaseId, "needs_review");
}

export async function getPendingPurchases(
  db: SupabaseClient,
): Promise<PurchaseWithSubmitter[]> {
  return listPendingPurchases(db);
}

/**
 * Owner approves a worker's received purchase: costs are set, stock lands, and
 * the receipt is marked approved. Payment is decoupled — approval never posts a
 * new payable. The one exception is a worker cash purchase (paid from the
 * register at submit): the drawer already moved, so we only reconcile that
 * register movement to the approved total if the owner corrected the cost.
 */
export async function approvePurchase(
  db: SupabaseClient,
  purchaseId: string,
  input: PurchaseApproveInput,
  reviewedBy: string,
): Promise<void> {
  const existing = await getPurchaseWithItems(db, purchaseId);
  if (!existing) throw new Error("Purchase not found");
  if (existing.purchase.status !== "needs_review") {
    throw new Error("Purchase is not pending review");
  }

  let totalFils = 0;

  for (const entry of input.items) {
    const pi = existing.items.find((i) => i.id === entry.purchaseItemId);
    if (!pi) throw new Error(`Purchase item ${entry.purchaseItemId} not found`);

    const lineTotalFils = Math.round(pi.purchaseQty * entry.unitCostFils);
    totalFils += lineTotalFils;

    await updatePurchaseItemCost(
      db,
      entry.purchaseItemId,
      entry.unitCostFils,
      lineTotalFils,
    );

    await landStock(db, pi.inventoryItemId, pi.baseQty, lineTotalFils);
  }

  // The delivery date the owner confirmed, defaulting to the day the worker
  // logged it — not today. Approving a week late must not book the stock a week
  // late, or every sale in between stays costed as if the goods never arrived.
  const effectiveOn = input.effectiveOn ?? existing.purchase.purchasedOn;
  await approvePurchaseRecord(db, purchaseId, totalFils, today(), effectiveOn);

  // Re-cost only after EVERY line has landed: a multi-line purchase must never
  // replay against a half-landed state.
  await recostAfterReceipt(db, existing.items, effectiveOn);

  // Worker cash purchase: register cash left the drawer when the worker
  // recorded it. Keep the drawer truthful — repost the payment at the approved
  // total (a no-op if the owner didn't change the cost).
  if (existing.purchase.isPaid && existing.purchase.paidMethod === "cash") {
    await deleteCashMovementsBySource(db, "purchase_payment", purchaseId);
    await postPurchasePayment(
      db,
      purchaseId,
      "cash",
      totalFils,
      existing.purchase.paidOn ?? existing.purchase.purchasedOn,
      reviewedBy,
    );
  }
}

export async function rejectPurchase(
  db: SupabaseClient,
  purchaseId: string,
): Promise<void> {
  const existing = await getPurchase(db, purchaseId);
  if (!existing) throw new Error("Purchase not found");
  if (existing.status !== "needs_review") {
    throw new Error("Purchase is not pending review");
  }
  // Reverse any payment already posted (a worker cash purchase deducted the
  // register at submit); voiding keeps the audit record.
  await deleteCashMovementsBySource(db, "purchase_payment", purchaseId);
  await voidPurchase(db, purchaseId);
}

export async function cancelPurchase(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const purchaseData = await getPurchaseWithItems(db, id);
  if (!purchaseData) throw new Error("Purchase not found");

  // Only an approved purchase actually moved stock; reverse it if so.
  if (purchaseData.purchase.status === "approved") {
    for (const pi of purchaseData.items) {
      const item = await getInventoryItem(db, pi.inventoryItemId);
      if (!item) continue;
      // Plain subtraction, deliberately unclamped. Stock is allowed to go
      // negative (POS deducts past zero), so clamping at 0 would destroy value
      // instead of reversing it — and un-landing a receipt must be the exact
      // inverse of landing it, or the re-cost replay cannot reconstruct history.
      await adjustStock(
        db,
        item.id,
        item.stockBaseQty - pi.baseQty,
        item.stockValueFils - pi.lineTotalFils,
      );
    }
  }

  await deleteCashMovementsBySource(db, "purchase_payment", id);
  await voidPurchase(db, id);

  // Removing a receipt changes the cost history just as much as adding one.
  if (purchaseData.purchase.status === "approved") {
    await recostAfterReceipt(
      db,
      purchaseData.items.map((i) => ({ inventoryItemId: i.inventoryItemId })),
      receiptDateOf(purchaseData.purchase),
      { triggerSource: "purchase_void", triggerId: id },
    );
  }
}

/**
 * Edit a purchase in place (owner). To keep weighted-average cost and the cash
 * ledger correct, this fully reverses the purchase's current effects (the same
 * reversal Void does) and re-applies the edited details, keeping the same id
 * and lifecycle status:
 *  - approved: stock is un-landed then re-landed at the new quantities/costs;
 *  - a posted payment (approved paid, or a worker cash purchase) is removed and
 *    re-posted at the new total;
 *  - ordered/needs_review touch no stock, so only the record and any register
 *    cash purchase are updated.
 */
export async function updatePurchase(
  db: SupabaseClient,
  purchaseId: string,
  input: PurchaseCreateInput,
  editedBy: string,
): Promise<void> {
  const existing = await getPurchaseWithItems(db, purchaseId);
  if (!existing) throw new Error("Purchase not found");
  const status = existing.purchase.status;
  if (status === "voided") throw new Error("Cannot edit a voided purchase");

  // 1. Reverse current effects. Only an approved purchase moved stock.
  if (status === "approved") {
    for (const pi of existing.items) {
      const item = await getInventoryItem(db, pi.inventoryItemId);
      if (!item) continue;
      // Plain subtraction, deliberately unclamped. Stock is allowed to go
      // negative (POS deducts past zero), so clamping at 0 would destroy value
      // instead of reversing it — and un-landing a receipt must be the exact
      // inverse of landing it, or the re-cost replay cannot reconstruct history.
      await adjustStock(
        db,
        item.id,
        item.stockBaseQty - pi.baseQty,
        item.stockValueFils - pi.lineTotalFils,
      );
    }
  }
  // Remove any payment cash movement (approved paid, or worker cash purchase).
  await deleteCashMovementsBySource(db, "purchase_payment", purchaseId);

  // 2. Recompute the edited lines.
  const itemDetails = await Promise.all(
    input.items.map(async (line) => {
      const item = await getInventoryItem(db, line.inventoryItemId);
      if (!item) {
        throw new Error(`Inventory item ${line.inventoryItemId} not found`);
      }
      const baseQty = purchaseToBaseQty(
        line.purchaseQty,
        item.unitsPerPurchase,
        item.basePerStock,
      );
      const lineTotalFils = Math.round(line.purchaseQty * line.unitCostFils);
      return { item, baseQty, lineTotalFils, line };
    }),
  );
  const totalFils = itemDetails.reduce((sum, d) => sum + d.lineTotalFils, 0);

  // 3. Replace the line items.
  await deletePurchaseItems(db, purchaseId);
  await insertPurchaseItems(
    db,
    itemDetails.map((d) => ({
      purchaseId,
      inventoryItemId: d.line.inventoryItemId,
      purchaseQty: d.line.purchaseQty,
      baseQty: d.baseQty,
      unitCostFils: d.line.unitCostFils,
      lineTotalFils: d.lineTotalFils,
      expiryDate: d.line.expiryDate ?? null,
    })),
  );

  // 4. Update the header. Ordered purchases are never paid.
  const purchasedOn = input.purchasedOn ?? existing.purchase.purchasedOn;
  const canPay = status !== "ordered";
  const isPaid = canPay && input.isPaid;
  // Money leaves the till/bank now for an approved payment, or for a worker
  // cash purchase (the register moved when it was recorded).
  const paying =
    isPaid &&
    !!input.paidMethod &&
    (status === "approved" ||
      (status === "needs_review" && input.paidMethod === "cash"));

  await updatePurchaseHeader(db, purchaseId, {
    supplierId: input.supplierId ?? null,
    purchasedOn,
    isPaid,
    paidMethod: isPaid ? (input.paidMethod ?? null) : null,
    paidOn: paying ? (existing.purchase.paidOn ?? purchasedOn) : null,
    dueDate: !isPaid ? (input.dueDate ?? null) : null,
    totalFils,
    ...(status === "approved"
      ? {
          effectiveOn:
            input.effectiveOn ?? receiptDateOf(existing.purchase),
        }
      : {}),
  });

  // 5. Re-apply effects.
  if (status === "approved") {
    for (const d of itemDetails) {
      await landStock(db, d.item.id, d.baseQty, d.lineTotalFils);
    }
    // Costs may have moved in either direction, and the receipt date itself may
    // have moved backwards — replay from whichever is earlier, across the items
    // on both the old and the new line-up.
    const newDate = input.effectiveOn ?? receiptDateOf(existing.purchase);
    await recostAfterReceipt(
      db,
      [
        ...existing.items.map((i) => ({ inventoryItemId: i.inventoryItemId })),
        ...itemDetails.map((d) => ({ inventoryItemId: d.item.id })),
      ],
      earliestDate(receiptDateOf(existing.purchase), newDate),
      { triggerSource: "purchase_edit", triggerId: purchaseId, triggeredBy: editedBy },
    );
  }
  if (paying && input.paidMethod) {
    await postPurchasePayment(
      db,
      purchaseId,
      input.paidMethod,
      totalFils,
      purchasedOn,
      editedBy,
    );
  }
}

/**
 * Worker submission. Two shapes:
 *  - supplier_delivery: goods arrived; recorded as needs_review, unpaid. The
 *    owner enters cost and approves before stock lands.
 *  - cash_purchase: bought with till cash; recorded as needs_review AND paid.
 *    The register cash-out is posted immediately so the drawer stays truthful;
 *    the owner still reviews the purchase and the payment.
 * Uses the cost-free operational view for item lookups.
 */
export async function recordWorkerPurchase(
  db: SupabaseClient,
  input: WorkerPurchaseCreateInput,
  createdBy: string,
): Promise<{ purchase: Purchase; items: PurchaseItem[] }> {
  const allItems = await listInventoryItemsOps(db);
  const itemMap = new Map(allItems.map((i) => [i.id, i]));

  const itemDetails = input.items.map((line) => {
    const item = itemMap.get(line.inventoryItemId);
    if (!item) {
      throw new Error(`Inventory item ${line.inventoryItemId} not found`);
    }
    if (item.expiry === "required" && !line.expiryDate) {
      throw new Error(`${item.name} needs an expiry date.`);
    }
    const baseQty = purchaseToBaseQty(
      line.purchaseQty,
      item.unitsPerPurchase,
      item.basePerStock,
    );
    const lineTotalFils = Math.round(line.purchaseQty * line.unitCostFils);
    return { item, baseQty, lineTotalFils, line };
  });

  const totalFils = itemDetails.reduce((sum, d) => sum + d.lineTotalFils, 0);
  const isCash = input.mode === "cash_purchase";
  const purchasedOn = input.purchasedOn ?? today();

  const purchase = await insertPurchase(db, {
    supplierId: input.supplierId ?? null,
    purchasedOn,
    isPaid: isCash,
    paidMethod: isCash ? "cash" : null,
    paidOn: isCash ? purchasedOn : null,
    dueDate: null,
    totalFils,
    createdBy,
    status: "needs_review",
  });

  const items = await insertPurchaseItems(
    db,
    itemDetails.map((d) => ({
      purchaseId: purchase.id,
      inventoryItemId: d.line.inventoryItemId,
      purchaseQty: d.line.purchaseQty,
      baseQty: d.baseQty,
      unitCostFils: d.line.unitCostFils,
      lineTotalFils: d.lineTotalFils,
      expiryDate: d.line.expiryDate ?? null,
    })),
  );

  // The till cash left the register now — post it immediately.
  if (isCash) {
    await postPurchasePayment(
      db,
      purchase.id,
      "cash",
      totalFils,
      purchasedOn,
      createdBy,
    );
  }

  return { purchase, items };
}
