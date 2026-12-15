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
  updatePurchaseWithEffects,
} from "@/repositories/purchases";
import { getInventoryItem, adjustStock } from "@/repositories/inventory-items";
import { listInventoryItemsOps } from "@/repositories/worker-inventory";
import { getPurchaseItemsOps } from "@/repositories/worker-purchases";
import {
  insertCashMovement,
  deleteCashMovementsBySource,
} from "@/repositories/cash-movements";
import {
  purchaseToBaseQty,
  receiveStock,
  reverseReceipt,
} from "@/lib/calculations/costing";
import { freeOfChargeMessage } from "@/lib/validators/inventory";
import { todayInBahrain } from "@/lib/dates";
import { assertEffectiveAtMatches } from "@/lib/validators/effective-at";
import {
  assertCountImpactConfirmed,
  type CountImpactConfirmation,
} from "./count-impact";

/**
 * Bahrain's date, not the server's.
 *
 * `new Date().toISOString()` is UTC, so between midnight and 03:00 Bahrain time
 * it returns YESTERDAY — the same bug `src/lib/dates.ts` exists to fix, and the
 * one B2-5 found in the expense forms. Here it dated `received_on`.
 */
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
  /** The receipt this stock came from, for the cost history. */
  from: { purchaseId: string; receivedOn: string; unitCostFils: number },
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
  await adjustStock(
    db,
    item.id,
    next.baseQty,
    next.valueFils,
    {
      sourceType: "purchase",
      sourceId: from.purchaseId,
      occurredOn: from.receivedOn,
      qtyBefore: item.stockBaseQty,
      valueBeforeFils: item.stockValueFils,
      unitCostFils: from.unitCostFils,
    },
    lastUnitCostFils,
  );
}

/**
 * Take a landed purchase line back out of stock.
 *
 * The inverse of `landStock`. It does NOT clamp at zero: see `reverseReceipt`.
 * The item's fallback unit cost is deliberately left alone — the average before
 * this receipt is not recoverable from the current state, and overwriting the
 * fallback with a figure derived from a reversed position would cost future
 * shortfalls at a number that was never real.
 */
async function unlandStock(
  db: SupabaseClient,
  inventoryItemId: string,
  baseQty: number,
  valueFils: number,
  from: { purchaseId: string; occurredOn: string; note: string },
): Promise<void> {
  const item = await getInventoryItem(db, inventoryItemId);
  if (!item) return;
  const next = reverseReceipt(
    { baseQty: item.stockBaseQty, valueFils: item.stockValueFils },
    baseQty,
    valueFils,
  );
  await adjustStock(db, item.id, next.baseQty, next.valueFils, {
    // Its own source type, not a negative 'purchase': the breakdown panel
    // ranks purchase prices, and a reversal is not a price.
    sourceType: "purchase_reverse",
    sourceId: from.purchaseId,
    occurredOn: from.occurredOn,
    qtyBefore: item.stockBaseQty,
    valueBeforeFils: item.stockValueFils,
    note: from.note,
  });
}

/**
 * "Paid" has to mean a movement exists. Checked before anything is written.
 *
 * Both `recordPurchase` and `updatePurchase` used to gate the cash movement on
 * the purchase's STATUS, so a purchase awaiting review and marked paid by bank
 * set is_paid = true and posted nothing. That is permanent: the purchase says it
 * is paid, the bank is never debited, and `getPayables` (which lists `!isPaid`)
 * drops it for good. Paying on delivery before the costs are reviewed is
 * ordinary, so there was never a reason to exclude it.
 *
 * The second guard is the same hole by another route. A `needs_review` purchase
 * can legitimately still total zero — the worker records the delivery, the owner
 * enters costs at approval — and marking THAT paid would again set is_paid with
 * no movement to post.
 */
function assertPayable(
  isPaid: boolean,
  paidMethod: "cash" | "bank" | null | undefined,
  totalFils: number,
): void {
  if (!isPaid) return;
  if (!paidMethod) {
    throw new Error("Choose how it was paid — cash or bank transfer.");
  }
  if (totalFils <= 0) {
    throw new Error(
      "Enter what it cost before marking it paid — a purchase cannot be paid " +
        "for 0.000 BHD.",
    );
  }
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
  assertEffectiveAtMatches(input.effectiveAt, purchasedOn, "delivery");

  // An order is a plan, not a purchase: it has nothing to pay yet.
  const isPaid = status !== "ordered" && input.isPaid;
  assertPayable(isPaid, input.paidMethod, totalFils);
  const paying = isPaid && !!input.paidMethod;
  // When the money left, which is not the same question as when the goods
  // arrived. Defaults to the purchase date on a fresh record, where the two
  // genuinely are the same event.
  const paidOn = paying ? (input.paidOn ?? purchasedOn) : null;

  const purchase = await insertPurchase(db, {
    supplierId: input.supplierId ?? null,
    purchasedOn,
    isPaid,
    paidMethod: paying ? input.paidMethod : null,
    paidOn,
    dueDate: input.dueDate ?? null,
    totalFils,
    createdBy,
    status,
    receivedOn: status === "approved" ? purchasedOn : null,
    effectiveAt: input.effectiveAt ?? null,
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

  // Stock lands only on approval; the payment is posted whenever one was made,
  // because money that has left the account is not waiting for a review.
  if (status === "approved") {
    for (const d of itemDetails) {
      await landStock(db, d.item.id, d.baseQty, d.lineTotalFils, {
        purchaseId: purchase.id,
        receivedOn: purchasedOn,
        unitCostFils: d.line.unitCostFils,
      });
    }
  }
  if (paying && input.paidMethod && paidOn) {
    await postPurchasePayment(
      db,
      purchase.id,
      input.paidMethod,
      totalFils,
      paidOn,
      createdBy,
    );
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
  /*
   * One date for the whole receipt: the stock, its cost-history rows and
   * `received_on` must agree, or the panel's running average sorts wrongly.
   *
   * `purchased_on` on this path is the day the ORDER was placed, so dating
   * stock to it would push receipts weeks too early — the same error as BUG 2
   * in the other direction. The arrival date is what is wanted, and the form
   * now carries it: `today()` remains the fallback for a receipt entered at
   * the door, which is the common case, while a receipt entered days later can
   * say so instead of being silently dated today. That is the "arrived on"
   * field this comment used to ask for.
   */
  const receivedOn = input.receivedOn ?? today();
  assertEffectiveAtMatches(input.effectiveAt, receivedOn, "delivery");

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
      await landStock(db, item.id, baseQty, pi.lineTotalFils, {
        purchaseId: purchaseId,
        receivedOn: receivedOn,
        unitCostFils: pi.unitCostFils,
      });
    } else {
      const unitCostFils = entry.unitCostFils ?? pi.unitCostFils;
      // Receiving as the owner auto-approves and lands the stock, so this is a
      // valuation moment like approval. An order can legitimately be drafted
      // with no expected price, but it cannot be RECEIVED without one: that is
      // how stock arrives worth nothing and wrecks the item's average.
      if (unitCostFils === 0 && !entry.freeOfCharge) {
        throw new Error(`${item.name}: ${freeOfChargeMessage}`);
      }
      const lineTotalFils = Math.round(entry.purchaseQty * unitCostFils);
      totalFils += lineTotalFils;
      await updatePurchaseItemReceived(db, pi.id, {
        purchaseQty: entry.purchaseQty,
        baseQty,
        unitCostFils,
        lineTotalFils,
        expiryDate: entry.expiryDate ?? pi.expiryDate,
      });
      await landStock(db, item.id, baseQty, lineTotalFils, {
        purchaseId: purchaseId,
        receivedOn: receivedOn,
        unitCostFils,
      });
    }
  }

  await approvePurchaseRecord(db, purchaseId, totalFils, receivedOn, {
    effectiveAt: input.effectiveAt ?? null,
  });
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

  /*
   * The arrival moment, recorded on the way to review. A worker receipt lands
   * no stock — the owner approves and prices it — but the goods are physically
   * on the shelf from now, so a count taken this evening counted them, and
   * that is exactly what `effective_at` is for.
   */
  await updatePurchaseStatus(db, purchaseId, "needs_review", {
    receivedOn: input.receivedOn ?? null,
    effectiveAt: input.effectiveAt ?? null,
  });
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
  /*
   * Stock lands on the day the goods ARRIVED, not the day the owner got round
   * to approving — BUG 2 in the audit, and the reason inventory counts could
   * not be measured against a date at all.
   *
   * `purchased_on` is what the worker recorded when they put the delivery in,
   * so it is the receipt date. Using `today()` here stamped 76 of 103 approved
   * purchases with a date up to 58 days late, which drove items negative and
   * made the ledger unable to say what a shelf held on any past day.
   *
   * This is the same convention `recordPurchase` already uses for an owner's
   * own purchase (`receivedOn: purchasedOn`, :253 and :275) — approval was the
   * one path that disagreed with it. Payment dating (`paid_on`) is a separate
   * fact and is untouched; no historical row is rewritten.
   */
  const receivedOn = existing.purchase.purchasedOn;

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

    await landStock(db, pi.inventoryItemId, pi.baseQty, lineTotalFils, {
      purchaseId,
      receivedOn,
      unitCostFils: entry.unitCostFils,
    });
  }

  await approvePurchaseRecord(db, purchaseId, totalFils, receivedOn);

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

/**
 * Owner rejects a pending purchase.
 *
 * `confirmation` guards one consequence that is not obvious from this page: an
 * approved count may have been measured against a shelf that included this
 * delivery, because the goods were there to be counted even though the receipt
 * was not approved. Rejecting it then leaves that count's stock short by the
 * delivery. See `assertCountImpactConfirmed`.
 */
export async function rejectPurchase(
  db: SupabaseClient,
  purchaseId: string,
  confirmation: CountImpactConfirmation = {},
): Promise<void> {
  const existing = await getPurchase(db, purchaseId);
  if (!existing) throw new Error("Purchase not found");
  if (existing.status !== "needs_review") {
    throw new Error("Purchase is not pending review");
  }
  await assertCountImpactConfirmed(
    db,
    "purchase",
    purchaseId,
    { action: "remove" },
    confirmation,
  );
  // Reverse any payment already posted (a worker cash purchase deducted the
  // register at submit); voiding keeps the audit record.
  await deleteCashMovementsBySource(db, "purchase_payment", purchaseId);
  await voidPurchase(db, purchaseId);
}

export async function cancelPurchase(
  db: SupabaseClient,
  id: string,
  confirmation: CountImpactConfirmation = {},
): Promise<void> {
  const purchaseData = await getPurchaseWithItems(db, id);
  if (!purchaseData) throw new Error("Purchase not found");

  /*
   * Same check as rejecting, and for the same reason. It is a no-op for an
   * approved purchase, whose quantity is in the ledger where a count read it
   * like any other movement — only a PENDING receipt is folded in as pending
   * work that a count can be left depending on.
   */
  await assertCountImpactConfirmed(
    db,
    "purchase",
    id,
    { action: "remove" },
    confirmation,
  );

  // Only an approved purchase actually moved stock; reverse it if so.
  if (purchaseData.purchase.status === "approved") {
    for (const pi of purchaseData.items) {
      await unlandStock(db, pi.inventoryItemId, pi.baseQty, pi.lineTotalFils, {
        purchaseId: id,
        // Dated today, because the stock leaves today. Backdating it to the
        // receipt would make every daily position between the two wrong.
        occurredOn: todayInBahrain(),
        note: "purchase voided",
      });
    }
  }

  await deleteCashMovementsBySource(db, "purchase_payment", id);
  await voidPurchase(db, id);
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
  confirmation: CountImpactConfirmation = {},
): Promise<void> {
  const existing = await getPurchaseWithItems(db, purchaseId);
  if (!existing) throw new Error("Purchase not found");
  const status = existing.purchase.status;
  if (status === "voided") throw new Error("Cannot edit a voided purchase");

  /*
   * 1. Work out the new lines and check everything that can be refused, BEFORE
   *    anything is written.
   *
   * This used to come after the reversal, so a rejected edit — an unknown item,
   * no payment method, a zero total marked paid — left the purchase's stock
   * already un-landed and its payment movement already deleted. The owner saw
   * an error message and the books silently lost a receipt. Reads first, then
   * writes.
   */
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
  /*
   * One date for the reversal and the replacement, so the two sit together in
   * the cost history and the running average between them is never read as a
   * real position the item was ever in. Today, not the receipt date: the stock
   * changes today, and backdating would make every daily position since wrong.
   */
  const editedOn = todayInBahrain();

  /*
   * Changing a PENDING receipt's quantities or its receipt date can leave an
   * approved count measured against a shelf that never existed — the count
   * folded this delivery in because the goods were there to be counted. Checked
   * here, with the rest of what can refuse the edit, so nothing has been
   * written when it does.
   */
  await assertCountImpactConfirmed(
    db,
    "purchase",
    purchaseId,
    {
      action: "edit",
      baseQtyByItem: itemDetails.reduce((map, d) => {
        // A purchase may list an item twice; the fold is their sum.
        map.set(d.item.id, (map.get(d.item.id) ?? 0) + d.baseQty);
        return map;
      }, new Map<string, number>()),
      effectiveOn: input.purchasedOn ?? existing.purchase.purchasedOn,
      /*
       * Passed through so the guard can see a saved ordering answer this edit
       * would contradict. `undefined` and `null` stay distinct all the way
       * down: one says "the time is not part of this edit", the other says
       * "erase it".
       */
      ...(input.effectiveAt !== undefined
        ? { effectiveAt: input.effectiveAt }
        : {}),
    },
    confirmation,
  );

  // Paid means a movement exists, whatever the review status. See assertPayable.
  assertPayable(
    status !== "ordered" && input.isPaid,
    input.paidMethod,
    totalFils,
  );

  /*
   * 2. One transaction for everything that follows.
   *
   * Un-land each old line, drop the payment movement, replace the lines, update
   * the header, land each new line, re-post the payment: seventeen writes for a
   * three-line purchase, in an order that cannot be reshuffled, so a failure in
   * the middle left the goods on the shelf and the books saying otherwise.
   *
   * Whether stock moves is decided inside the function from the locked status,
   * not from `status` read above — a purchase approved between that read and
   * this call would otherwise have its edit applied with no stock effect at all.
   */
  const canPay = status !== "ordered";
  const isPaid = canPay && input.isPaid;
  const paying = isPaid && !!input.paidMethod;

  const purchasedOn = input.purchasedOn ?? existing.purchase.purchasedOn;
  assertEffectiveAtMatches(
    input.effectiveAt !== undefined
      ? input.effectiveAt
      : existing.purchase.effectiveAt,
    purchasedOn,
    "delivery",
  );

  await updatePurchaseWithEffects(db, {
    purchaseId,
    supplierId: input.supplierId ?? null,
    purchasedOn: input.purchasedOn ?? existing.purchase.purchasedOn,
    isPaid,
    paidMethod: isPaid ? (input.paidMethod ?? null) : null,
    /*
     * When the money moved, which is its own fact. Falling back to
     * `purchasedOn` backdated the payment to the day the goods arrived — the
     * pattern B2-5 removed from expenses, where it put 865.000 BHD of November
     * cash into August and September periods. Keep an existing payment date;
     * otherwise money moves the day it is recorded. One value, used for both
     * the header and the movement, so the two cannot disagree.
     */
    paidOn: paying
      ? (input.paidOn ?? existing.purchase.paidOn ?? editedOn)
      : null,
    dueDate: !isPaid ? (input.dueDate ?? null) : null,
    totalFils,
    lines: itemDetails.map((d) => ({
      inventoryItemId: d.line.inventoryItemId,
      purchaseQty: d.line.purchaseQty,
      baseQty: d.baseQty,
      unitCostFils: d.line.unitCostFils,
      lineTotalFils: d.lineTotalFils,
      expiryDate: d.line.expiryDate ?? null,
    })),
    editedOn,
    actor: editedBy,
    /*
     * `undefined` means the edit said nothing about the arrival time, and a
     * delivery recorded before this field existed must keep its honest
     * "never recorded" rather than acquiring the moment its price was fixed.
     * An explicit `null` is the owner erasing a time known to be wrong.
     */
    setEffectiveAt: input.effectiveAt !== undefined,
    effectiveAt: input.effectiveAt ?? null,
  });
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
  assertEffectiveAtMatches(input.effectiveAt, purchasedOn, "delivery");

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
    /*
     * When the goods actually arrived, as the worker recorded it. This is the
     * whole point of the field: a delivery dated on a count's own day can now
     * be ordered against that count from a fact rather than from the owner's
     * memory weeks later.
     */
    effectiveAt: input.effectiveAt ?? null,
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
