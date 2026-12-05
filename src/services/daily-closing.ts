import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  DailyClosing,
  DailyClosingWithSubmitter,
  ClosingReviewDetails,
  DeliveryClosingLine,
} from "@/types/closing";
import type {
  DailyClosingCreateInput,
  DailyClosingUpdateInput,
} from "@/lib/validators/closing";
import { bhdToFils } from "@/lib/calculations/currency";
import {
  computeExpectedDrawer,
  cashVarianceFils,
  type ExpectedDrawer,
} from "@/lib/calculations/drawer";
import { todayInBahrain } from "@/lib/dates";
import {
  insertDailyClosing,
  insertDeliveryClosingLines,
  getDeliveryClosingLines,
  listDailyClosings,
  listPendingDailyClosings,
  listNonVoidedClosingDates,
  getDailyClosingByDate,
  getDailyClosing,
  updateDailyClosingStatus,
  approveDailyClosingWithEffects,
  updateDailyClosingWithEffects,
  deleteDailyClosing,
  type ClosingSettlementRow,
} from "@/repositories/daily-closing";
import {
  getRegisterBalance,
  getRegisterBalanceBefore,
  listAccountMovementsForDate,
} from "@/repositories/cash-movements";
import {
  listSettlementsByClosing,
} from "@/repositories/settlements";
import { listRegisterCashOutsForDate } from "@/repositories/register-cash-outs";
import { listCashPurchasesForDate } from "@/repositories/purchases";
import { listWasteLogsForDate } from "@/repositories/waste";
import { listComplimentaryLogsForDate } from "@/repositories/complimentary";
import { getPlatforms } from "@/services/delivery";
import { listAllRates } from "@/repositories/delivery-platform-rates";
import {
  commissionFils,
  rateOn,
} from "@/lib/calculations/delivery-rates";
import type { DeliveryPlatformRate } from "@/types/delivery";

/** Current net register cash (in − out across all dates), in fils. */
export async function getRegisterCashBalance(
  db: SupabaseClient,
): Promise<number> {
  return getRegisterBalance(db);
}

/**
 * Cash that left the register on a given date (in fils).
 *
 * Kept for the review screen, which lists these rows beside the drawer figures.
 * The reconciliation itself no longer adds this up on its own — see
 * `getExpectedDrawer`: reading only these two source tables missed every cash
 * expense, deposit to bank, manual cash-log entry and balance adjustment.
 */
export async function getCashOutForDate(
  db: SupabaseClient,
  date: string,
): Promise<number> {
  const [cashOuts, cashPurchases] = await Promise.all([
    listRegisterCashOutsForDate(db, date),
    listCashPurchasesForDate(db, date),
  ]);
  const cashOutsFils = cashOuts.reduce((s, c) => s + c.amountFils, 0);
  const purchasesFils = cashPurchases.reduce((s, p) => s + p.totalFils, 0);
  return cashOutsFils + purchasesFils;
}

/**
 * Expected cash in the drawer at end of day, with its workings.
 *
 * Built from the register's own ledger for that date, so every kind of movement
 * counts by construction, plus the cash known to have left the drawer that the
 * ledger has not recorded yet. `ignoreClosingId` excludes a closing's own
 * posted cash sales, which are already in `cashSalesFils` — so this gives the
 * same answer before approval, at approval and after an edit.
 *
 * `db` must be able to read cash_movements / purchases (owner client, or the
 * service-role client when called from a worker-triggered route).
 */
export async function getExpectedDrawer(
  db: SupabaseClient,
  reportDate: string,
  cashSalesFils: number,
  ignoreClosingId?: string | null,
): Promise<ExpectedDrawer> {
  const [openingFils, dayMovements, cashOuts, cashPurchases] =
    await Promise.all([
      getRegisterBalanceBefore(db, reportDate),
      listAccountMovementsForDate(db, "register", reportDate),
      listRegisterCashOutsForDate(db, reportDate),
      listCashPurchasesForDate(db, reportDate),
    ]);

  return computeExpectedDrawer({
    openingFils,
    cashSalesFils,
    dayRows: dayMovements.map((m) => ({
      direction: m.direction,
      amountFils: m.amountFils,
      sourceType: m.sourceType,
      sourceId: m.sourceId,
    })),
    outflowSources: [
      ...cashOuts.map((c) => ({
        id: c.id,
        sourceType: "register_cash_out",
        amountFils: c.amountFils,
      })),
      ...cashPurchases.map((p) => ({
        id: p.id,
        sourceType: "purchase",
        amountFils: p.totalFils,
      })),
    ],
    ignoreSourceId: ignoreClosingId,
  });
}

/** Just the expected figure, for callers that store it. */
export async function computeExpectedCashFils(
  db: SupabaseClient,
  reportDate: string,
  cashSalesFils: number,
  ignoreClosingId?: string | null,
): Promise<number> {
  const drawer = await getExpectedDrawer(
    db,
    reportDate,
    cashSalesFils,
    ignoreClosingId,
  );
  return drawer.expectedFils;
}

export interface ClosingFigures {
  discountFils: number;
  cashSalesFils: number;
  cardSalesFils: number;
  benefitpaySalesFils: number;
  deliverySalesFils: number;
  grossSalesFils: number;
  totalOrders: number;
  /** null when the till was not counted — not the same as 0. */
  cashCountedFils: number | null;
  /** Per-platform lines converted to fils (before the >0 filter). */
  deliveryLines: { platformId: string; salesFils: number; orders: number }[];
}

/**
 * Convert the BHD figures a closing carries into integer fils and derive the
 * totals (delivery sales, gross sales, total orders). Shared by create and edit
 * so both compute the stored numbers the exact same way.
 */
export function computeClosingFigures(
  input: DailyClosingUpdateInput,
): ClosingFigures {
  const cashSalesFils = bhdToFils(input.cashSalesBhd);
  const cardSalesFils = bhdToFils(input.cardSalesBhd);
  const benefitpaySalesFils = bhdToFils(input.benefitpaySalesBhd);

  const deliveryLines = input.deliveryLines.map((l) => ({
    platformId: l.platformId,
    salesFils: bhdToFils(l.salesBhd),
    orders: l.orders,
  }));
  const deliverySalesFils = deliveryLines.reduce(
    (sum, l) => sum + l.salesFils,
    0,
  );
  const deliveryOrders = deliveryLines.reduce((sum, l) => sum + l.orders, 0);

  return {
    discountFils: bhdToFils(input.discountBhd),
    cashSalesFils,
    cardSalesFils,
    benefitpaySalesFils,
    deliverySalesFils,
    grossSalesFils:
      cashSalesFils + cardSalesFils + benefitpaySalesFils + deliverySalesFils,
    totalOrders:
      input.cashOrders +
      input.cardOrders +
      input.benefitpayOrders +
      deliveryOrders,
    cashCountedFils:
      input.cashCountedBhd === null || input.cashCountedBhd === undefined
        ? null
        : bhdToFils(input.cashCountedBhd),
    deliveryLines,
  };
}

/**
 * Submit an end-of-day closing (worker via the wizard, or owner back-filling a
 * missed day). Money arrives in BHD and is converted to fils here. The expected
 * drawer cash is computed by the caller (it needs to read the cash log, which
 * workers can't) and passed in; the variance is counted minus expected. Created
 * as needs_review; one non-voided closing per date, and never a future date.
 */
export async function submitDailyClosing(
  db: SupabaseClient,
  input: DailyClosingCreateInput,
  createdBy: string,
  cashExpectedFils: number,
): Promise<DailyClosing> {
  if (input.reportDate > todayInBahrain()) {
    throw new Error("Cannot close a future date");
  }

  const existing = await getDailyClosingByDate(db, input.reportDate);
  if (existing) {
    throw new Error("A closing for this date already exists");
  }

  const f = computeClosingFigures(input);

  const closing = await insertDailyClosing(db, {
    reportDate: input.reportDate,
    totalOrders: f.totalOrders,
    discountFils: f.discountFils,
    cashSalesFils: f.cashSalesFils,
    cashOrders: input.cashOrders,
    cardSalesFils: f.cardSalesFils,
    cardOrders: input.cardOrders,
    benefitpaySalesFils: f.benefitpaySalesFils,
    benefitpayOrders: input.benefitpayOrders,
    deliverySalesFils: f.deliverySalesFils,
    grossSalesFils: f.grossSalesFils,
    cashCountedFils: f.cashCountedFils,
    cashExpectedFils,
    cashVarianceFils: cashVarianceFils(f.cashCountedFils, cashExpectedFils),
    notes: input.notes,
    createdBy,
  });

  // Only persist platforms actually entered (sales or orders > 0).
  const linesToSave = f.deliveryLines.filter(
    (l) => l.salesFils > 0 || l.orders > 0,
  );
  await insertDeliveryClosingLines(db, closing.id, linesToSave);

  return closing;
}

/**
 * Owner edits an existing closing's figures. Recomputes all totals and the
 * drawer reconciliation against the current cash log. Editing an already-approved
 * day rewrites its posted money effects: the register cash-in and the auto-created
 * settlements are reversed and re-posted with the new numbers. If any of those
 * settlements was already reconciled (received into the bank), the edit is blocked
 * so the bank balance can't be corrupted. The report date is immutable.
 */
export async function updateClosing(
  db: SupabaseClient,
  id: string,
  input: DailyClosingUpdateInput,
  editedBy: string,
): Promise<DailyClosing> {
  const closing = await getDailyClosing(db, id);
  if (!closing) throw new Error("Closing not found");
  if (closing.status === "voided") {
    throw new Error("Cannot edit a rejected closing");
  }

  const f = computeClosingFigures(input);
  // Ignores this closing's own movements: an approved day already posted its
  // cash sales, and they are counted once through f.cashSalesFils.
  const cashExpectedFils = await computeExpectedCashFils(
    db,
    closing.reportDate,
    f.cashSalesFils,
    id,
  );

  const wasApproved = closing.status === "approved";
  if (wasApproved) {
    // Checked here for a readable message; the function re-checks it under the
    // row lock, where a reconciliation confirmed in between cannot slip past.
    const settlements = await listSettlementsByClosing(db, id);
    if (settlements.some((s) => s.status === "received")) {
      throw new Error(
        "This day's card, BenefitPay or delivery money has already been reconciled. Undo the reconciliation before editing this closing.",
      );
    }
  }

  const linesToSave = f.deliveryLines.filter(
    (l) => l.salesFils > 0 || l.orders > 0,
  );

  // Built from the edited figures, not from the stored ones: the old code wrote
  // the lines and then read them back to work out the settlements.
  const edited: DailyClosing = {
    ...closing,
    cardSalesFils: f.cardSalesFils,
    benefitpaySalesFils: f.benefitpaySalesFils,
    cashSalesFils: f.cashSalesFils,
  };
  const settlements = wasApproved
    ? await buildClosingSettlements(db, edited, linesToSave)
    : [];

  // Figures, delivery lines and money effects in one transaction. Previously
  // the movement and the pending settlements were deleted FIRST and re-posted
  // last, so a failure in between lost a day's money effects while the day
  // still read as approved.
  await updateDailyClosingWithEffects(db, {
    id,
    figures: {
      totalOrders: f.totalOrders,
      discountFils: f.discountFils,
      cashSalesFils: f.cashSalesFils,
      cashOrders: input.cashOrders,
      cardSalesFils: f.cardSalesFils,
      cardOrders: input.cardOrders,
      benefitpaySalesFils: f.benefitpaySalesFils,
      benefitpayOrders: input.benefitpayOrders,
      deliverySalesFils: f.deliverySalesFils,
      grossSalesFils: f.grossSalesFils,
      cashCountedFils: f.cashCountedFils,
      cashExpectedFils,
      cashVarianceFils: cashVarianceFils(f.cashCountedFils, cashExpectedFils),
      notes: input.notes,
    },
    expectedFils: cashExpectedFils,
    varianceFils: cashVarianceFils(f.cashCountedFils, cashExpectedFils),
    deliveryLines: linesToSave,
    repost: wasApproved,
    cashInFils: f.cashSalesFils,
    settlements,
    actor: editedBy,
  });

  const updated = await getDailyClosing(db, id);
  if (!updated) throw new Error("Closing not found");
  return updated;
}

export async function getAllClosings(
  db: SupabaseClient,
): Promise<DailyClosingWithSubmitter[]> {
  return listDailyClosings(db);
}

export async function getPendingClosings(
  db: SupabaseClient,
): Promise<DailyClosingWithSubmitter[]> {
  return listPendingDailyClosings(db);
}

export async function getClosingForDate(
  db: SupabaseClient,
  reportDate: string,
): Promise<DailyClosing | null> {
  return getDailyClosingByDate(db, reportDate);
}

/** Dates (YYYY-MM-DD) that already have a non-voided closing. */
export async function getNonVoidedClosingDates(
  db: SupabaseClient,
): Promise<string[]> {
  return listNonVoidedClosingDates(db);
}

export async function deleteOwnClosing(
  db: SupabaseClient,
  id: string,
  userId: string,
): Promise<void> {
  const closing = await getDailyClosing(db, id);
  if (!closing) throw new Error("Closing not found");
  if (closing.createdBy !== userId) {
    throw new Error("You can only delete your own closing");
  }
  if (closing.status !== "needs_review") {
    throw new Error("Can only delete a pending closing");
  }
  await deleteDailyClosing(db, id);
}

/**
 * Owner reviews a closing. Approving finalizes it as the official record for the
 * day AND moves money: the day's cash sales land in the register, and pending
 * settlements ("money I should receive") are created per channel/platform.
 * Rejecting voids it (the worker can then resubmit a corrected closing).
 * No inventory effect — Daily EOD is the revenue record, not a stock movement.
 */
export async function reviewClosing(
  db: SupabaseClient,
  id: string,
  action: "approve" | "reject",
  reviewedBy: string,
): Promise<void> {
  const closing = await getDailyClosing(db, id);
  if (!closing) throw new Error("Closing not found");
  if (closing.status !== "needs_review") {
    throw new Error("Closing is not pending review");
  }

  if (action === "reject") {
    await updateDailyClosingStatus(db, id, "voided", reviewedBy);
    return;
  }

  // Re-freeze the drawer reconciliation as the official record: cash-outs may
  // have been added/approved since the worker submitted, so recompute against
  // the current cash log (the owner client can read it).
  const expectedFils = await computeExpectedCashFils(
    db,
    closing.reportDate,
    closing.cashSalesFils,
    id,
  );

  const lines = await getDeliveryClosingLines(db, id);
  const settlements = await buildClosingSettlements(db, closing, lines);

  // One transaction for the reconciliation, the status, the register cash-in
  // and every settlement. These were up to eight separate writes; a failure
  // part-way through left a day approved with its cash in the register and part
  // of what it is owed never recorded. The function also takes the row lock
  // before re-checking the status, so two approvals of the same day cannot both
  // post the money.
  await approveDailyClosingWithEffects(db, {
    id,
    expectedFils,
    varianceFils: cashVarianceFils(closing.cashCountedFils, expectedFils),
    cashInFils: closing.cashSalesFils,
    settlements,
    reviewedBy,
  });
}

/**
 * Everything the owner needs to review one day's closing: the drawer
 * reconciliation plus the day's waste, complimentary items, register cash-outs,
 * cash purchases and delivery lines. Read with an owner (or service-role) client.
 */
export async function getClosingReviewDetails(
  db: SupabaseClient,
  closingId: string,
): Promise<ClosingReviewDetails> {
  const closing = await getDailyClosing(db, closingId);
  if (!closing) throw new Error("Closing not found");

  const date = closing.reportDate;
  const [
    drawer,
    cashOutTodayFils,
    deliveryLines,
    waste,
    complimentary,
    cashOuts,
    cashPurchases,
  ] = await Promise.all([
    // The same function the reconciliation itself uses, so the owner is shown
    // the figure that was stored, not a second calculation of it.
    getExpectedDrawer(db, date, closing.cashSalesFils, closingId),
    getCashOutForDate(db, date),
    getDeliveryClosingLines(db, closingId),
    listWasteLogsForDate(db, date),
    listComplimentaryLogsForDate(db, date),
    listRegisterCashOutsForDate(db, date),
    listCashPurchasesForDate(db, date),
  ]);

  return {
    closingId,
    reportDate: date,
    openingRegisterFils: drawer.openingFils,
    cashSalesFils: closing.cashSalesFils,
    cashOutTodayFils,
    otherInFils: drawer.otherInFils,
    ledgerOutFils: drawer.ledgerOutFils,
    unpostedOutFils: drawer.unpostedOutFils,
    cashExpectedFils: drawer.expectedFils,
    cashCountedFils: closing.cashCountedFils,
    cashVarianceFils: cashVarianceFils(
      closing.cashCountedFils,
      drawer.expectedFils,
    ),
    deliveryLines,
    waste,
    complimentary,
    cashOuts,
    cashPurchases,
  };
}

/**
 * The pending settlements a day's approval creates: one per channel that took
 * money, and one per delivery platform.
 *
 * Built here rather than in SQL. Commission comes from each platform's rate and
 * fixed fee per order — business logic, and already in `src/services/delivery.ts`.
 * Writing it a second time in plpgsql would give the same question two answers.
 * The rows go to the database as one argument and are written in one
 * transaction with everything else the approval does.
 */
async function buildClosingSettlements(
  db: SupabaseClient,
  closing: DailyClosing,
  lines: DeliveryClosingLine[],
): Promise<ClosingSettlementRow[]> {
  const rows: ClosingSettlementRow[] = [];

  if (closing.cardSalesFils > 0) {
    rows.push({
      channel: "card",
      platform: null,
      expectedFils: closing.cardSalesFils,
      accruedFeeFils: null,
      grossFils: closing.cardSalesFils,
    });
  }
  if (closing.benefitpaySalesFils > 0) {
    rows.push({
      channel: "benefitpay",
      platform: null,
      expectedFils: closing.benefitpaySalesFils,
      accruedFeeFils: null,
      grossFils: closing.benefitpaySalesFils,
    });
  }

  const withSales = lines.filter((l) => l.salesFils > 0);
  if (withSales.length > 0) {
    const [platforms, rates] = await Promise.all([
      getPlatforms(db),
      listAllRates(db),
    ]);
    const byId = new Map(platforms.map((p) => [p.id, p]));
    const ratesByPlatform = new Map<string, DeliveryPlatformRate[]>();
    for (const r of rates) {
      const list = ratesByPlatform.get(r.platformId) ?? [];
      list.push(r);
      ratesByPlatform.set(r.platformId, list);
    }

    for (const line of withSales) {
      const p = byId.get(line.platformId);
      // The rate in force ON THE DAY BEING CLOSED, not the platform's current
      // one. Approving last week's EOD today used to charge today's rate to
      // last week's sales, and nothing recorded which rate had been used.
      const rate = rateOn(
        ratesByPlatform.get(line.platformId) ?? [],
        closing.reportDate,
      );
      // No rate on record for that date: fall back to the platform's configured
      // rate, which is what the whole app did before rate history existed. The
      // snapshot is left NULL so the row says plainly that the rate is not
      // known, rather than naming one it cannot stand behind.
      const bps = rate?.commissionBps ?? p?.commissionBps ?? 0;
      const fixed = rate?.fixedFeeFils ?? p?.fixedFeeFils ?? 0;
      const fee = p ? commissionFils(line.salesFils, line.orders, bps, fixed) : 0;
      rows.push({
        channel: "delivery",
        platform: line.platformName ?? p?.name ?? null,
        platformId: line.platformId,
        expectedFils: Math.max(0, line.salesFils - fee),
        accruedFeeFils: fee,
        grossFils: line.salesFils,
        commissionBps: rate ? bps : null,
        fixedFeeFils: rate ? fixed : null,
      });
    }
  }

  return rows;
}
