import type { SupabaseClient } from "@supabase/supabase-js";
import { ageingOf } from "@/lib/calculations/payables";
import { listSuppliers } from "@/repositories/suppliers";
import {
  deleteOpeningBalance,
  listOpeningBalances,
  recordOpeningBalance,
} from "@/repositories/opening-balances";
import {
  listPeriodLocks,
  setPeriodLock,
  clearPeriodLock,
} from "@/repositories/period-locks";
import {
  listBankReconciliations,
  completeBankReconciliation,
  unclearCashMovement,
  deleteBankReconciliation,
} from "@/repositories/bank-reconciliations";
import {
  reconciliationOf,
  driftOf,
} from "@/lib/calculations/reconciliation";
import {
  listOwnerCapital,
  recordOwnerCapitalEntry,
  classifyCashMovementAsCapital,
  deleteOwnerCapitalEntry,
} from "@/repositories/owner-capital";
import {
  capitalPositionOf,
  fundingGapFils,
} from "@/lib/calculations/owner-capital";
import {
  allocateSettlementPayment,
  deleteSettlementAtomic,
  deleteSettlementPaymentAtomic,
} from "@/repositories/settlement-allocations";
import type {
  CashMovement,
  ExpenseWithLines,
  MoneySummary,
  Settlement,
  CashFlowProjection,
  PlatformInvoice,
  PlatformInvoiceRow,
  OpeningBalance,
  BankReconciliation,
  ReconciliationWorksheet,
  PeriodLockState,
  OwnerCapitalEntry,
  CapitalPosition,
  Payable,
  PayableAgeing,
} from "@/types/money";
import type { Purchase } from "@/types/inventory";
import type {
  ExpenseCreateInput,
  ExpenseUpdateInput,
  CashMovementCreateInput,
  CashTransferInput,
  SettlementCreateInput,
  SettlementPayoutInput,
  SettlementCommissionInput,
  PlatformInvoiceCreateInput,
  RecurringCostCreateInput,
  PurchasePayInput,
  OpeningBalanceInput,
  ReconciliationInput,
  PeriodLockInput,
  OwnerCapitalInput,
  CapitalClassifyInput,
  ExpensePayInput,
} from "@/lib/validators/money";
import type {
  RecurringCost,
  SettlementLedger,
  SettlementPayment,
  LedgerChannel,
  BalanceAdjustment,
  CashAccount,
} from "@/types/money";
import type { BalanceAdjustmentInput } from "@/lib/validators/money";
import { bhdToFils } from "@/lib/calculations/currency";
import {
  addDays,
  monthBoundsOf,
  todayInBahrain,
  type Period,
} from "@/lib/dates";
import {
  apportionToPeriod,
  daysInclusive,
  paymentWindow,
} from "@/lib/calculations/fee-apportionment";
import {
  insertExpense,
  listExpenses,
  deleteExpenseWithAudit,
  sumExpensesBetween,
  updateExpenseWithMovement,
  getExpense,
  listUnpaidExpenses,
} from "@/repositories/expenses";
import {
  insertCashMovement,
  listCashMovements,
  getCashMovement,
  deleteCashMovement,
  getCashPosition,
  getRegisterBalance,
  getBankBalance,
  getBalanceAsOf,
  findCashMovementsBySource,
  deleteCashMovementsBySource,
  transferRegisterToBank,
} from "@/repositories/cash-movements";
import {
  listPurchases,
  getPurchase,
  markPurchasePaid,
} from "@/repositories/purchases";
import {
  insertSettlement,
  listSettlements,
  listSettlementsThrough,

} from "@/repositories/settlements";
import {
  insertRecurringCost,
  listRecurringCosts,
  getRecurringCost,
  updateRecurringCost,
  deleteRecurringCost,
} from "@/repositories/recurring-costs";
import {
  listPlatformInvoices,
  insertPlatformInvoice,
  deletePlatformInvoice,
} from "@/repositories/platform-invoices";
import { invoiceStatus } from "@/lib/calculations/settlement-fees";
import {
  insertSettlementPayment,
  listSettlementPaymentsThrough,
} from "@/repositories/settlement-payments";
import {
  recordBalanceCheck,
  deleteBalanceCheck,
  listBalanceAdjustments,
  getBalanceAdjustment,
} from "@/repositories/balance-adjustments";
import { methodToAccount } from "@/lib/calculations/payment-accounts";

// ---------- Expenses --------------------------------------------------------

/**
 * Method -> account routing. Re-exported under its old name so the call sites
 * below read unchanged; the rule itself now lives in
 * `src/lib/calculations/payment-accounts.ts` so the forms resolve the account
 * exactly as the server does.
 */
const expenseMethodToAccount = methodToAccount;

export async function recordExpense(
  db: SupabaseClient,
  input: ExpenseCreateInput,
  createdBy: string,
): Promise<ExpenseWithLines> {
  const lines = input.lines.map((l) => ({
    category: l.category,
    amountFils: bhdToFils(l.amountBhd),
    description: l.description,
  }));
  const totalFils = lines.reduce((sum, l) => sum + l.amountFils, 0);
  const account = expenseMethodToAccount(input.method);

  // Omitted, the expense is unpaid: the cost is recognised but no money has
  // moved yet, so there is no cash movement to post.
  const paidOn = input.paidOn ?? null;

  const { record: expense, replayed } = await insertExpense(db, {
    recognisedOn: input.recognisedOn,
    dueOn: input.dueOn,
    paidOn,
    method: input.method,
    account,
    note: input.note,
    reference: input.reference ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    totalFils,
    createdBy,
    lines,
  });

  // A replay was already recorded, movement and all. Posting again would debit
  // the account twice for one receipt, which is exactly what the key prevents.
  if (replayed) return expense;

  if (totalFils > 0 && paidOn !== null) {
    await insertCashMovement(db, {
      direction: "out",
      reason: expenseMovementReason(input.method),
      amountFils: totalFils,
      method: input.method,
      // The date the money moved, not the period it belongs to.
      occurredOn: paidOn,
      affectsPl: true,
      account,
      sourceType: "expense",
      sourceId: expense.id,
      createdBy,
    });
  }

  return expense;
}

/** The reason text a movement carries, so create and edit never diverge. */
export function expenseMovementReason(method: string): string {
  return `Expense — ${method}`;
}

/**
 * Correct an expense in place, moving its money to the right account.
 *
 * Before this existed the only way to fix a wrong payment method was to delete
 * the expense and record it again, which lost the record's identity and its
 * history — 0 of the 40 expenses ever recorded had been modified. The
 * 2026-09-26 electricity bill, saved as "Cash" and taken out of the till,
 * could not be put right at all.
 *
 * The expense keeps its id. Changing the method from Cash to Bank transfer
 * reverses the register debit and re-posts it against the bank, in one
 * transaction, and the before/after state is kept in `expense_edits`.
 */
export async function updateExpense(
  db: SupabaseClient,
  id: string,
  input: ExpenseUpdateInput,
  actor: string,
): Promise<ExpenseWithLines> {
  const lines = input.lines.map((l) => ({
    category: l.category,
    amountFils: bhdToFils(l.amountBhd),
    description: l.description,
  }));
  const totalFils = lines.reduce((sum, l) => sum + l.amountFils, 0);
  const account = expenseMethodToAccount(input.method);

  await updateExpenseWithMovement(db, id, {
    recognisedOn: input.recognisedOn,
    dueOn: input.dueOn,
    paidOn: input.paidOn ?? null,
    method: input.method,
    account,
    note: input.note,
    totalFils,
    movementReason: expenseMovementReason(input.method),
    lines,
    actor,
  });

  const updated = await getExpense(db, id);
  if (!updated) throw new Error("Expense not found after the edit");
  return updated;
}

export async function getAllExpenses(
  db: SupabaseClient,
): Promise<ExpenseWithLines[]> {
  return listExpenses(db);
}

/**
 * Delete an expense. One transaction, and the trail survives it.
 *
 * Previously this deleted the cash movement and then the expense as two
 * separate calls, so a failure between them left an expense that claimed money
 * had moved from an account nothing had debited. It also recorded nothing, and
 * the expense's edit history cascaded away with the row — so a deleted expense
 * left no way to say what it had been.
 */
export async function removeExpense(
  db: SupabaseClient,
  id: string,
  actor: string,
): Promise<void> {
  return deleteExpenseWithAudit(db, id, actor);
}

// ---------- Cash movements --------------------------------------------------

export async function recordCashMovement(
  db: SupabaseClient,
  input: CashMovementCreateInput,
  createdBy: string,
): Promise<CashMovement> {
  return insertCashMovement(db, {
    direction: input.direction,
    reason: input.reason,
    amountFils: bhdToFils(input.amountBhd),
    method: input.method,
    occurredOn: input.occurredOn,
    affectsPl: input.affectsPl,
    account: input.account,
    note: input.note,
    createdBy,
  });
}

/**
 * Move cash from the register to the bank (a deposit). Recorded as two linked
 * movements: register `out` + bank `in`. Total money is unchanged; only the
 * register/bank split shifts.
 */
export async function transferToBank(
  db: SupabaseClient,
  input: CashTransferInput,
  createdBy: string,
): Promise<string> {
  // One database transaction, not two inserts. A deposit that half-applied put
  // the money out of the till and never into the bank — destroyed, as far as
  // every report is concerned, with the two accounts permanently disagreeing.
  //
  // This replaced a compensating delete, which only tidied up after an error it
  // actually saw: a crash between the two statements still left a single leg.
  // Both legs now commit together or not at all.
  //
  // They share one transfer id, so the Cash Log can refuse to delete either on
  // its own and `removeCashTransfer` can reverse the pair as one thing.
  return transferRegisterToBank(db, {
    amountFils: bhdToFils(input.amountBhd),
    occurredOn: input.occurredOn,
    note: input.note,
    actor: createdBy,
  });
}

/** Marks both legs of a register-to-bank transfer as one operation. */
export const TRANSFER_SOURCE_TYPE = "cash_transfer";

/**
 * Reverse a whole register-to-bank transfer, both legs together. The Cash Log
 * refuses to delete a single leg, so this is the only way to undo one.
 */
export async function removeCashTransfer(
  db: SupabaseClient,
  transferId: string,
): Promise<void> {
  const legs = await findCashMovementsBySource(
    db,
    TRANSFER_SOURCE_TYPE,
    transferId,
  );
  if (legs.length === 0) throw new Error("Transfer not found");

  await deleteCashMovementsBySource(db, TRANSFER_SOURCE_TYPE, transferId);
}

export async function getAllCashMovements(
  db: SupabaseClient,
): Promise<CashMovement[]> {
  return listCashMovements(db);
}

// ---------- Balance adjustments ---------------------------------------------

/**
 * Reconcile an account to the physically counted amount. The expected balance
 * is recomputed HERE, at confirm time — movements may have landed since any
 * preview the owner saw. The check is always logged (a zero diff is a valuable
 * "verified correct" audit point); a non-zero diff additionally posts one cash
 * movement that brings the account to exactly the counted amount.
 */
/**
 * Record what an account actually held, and post the difference.
 *
 * One transaction, and the expectation is the account's balance **on the date
 * of the count** — previously it was today's all-time balance whatever date the
 * owner gave, so reconciling a past day turned every movement since into a
 * discrepancy and then posted it as one.
 */
export async function recordBalanceAdjustment(
  db: SupabaseClient,
  input: BalanceAdjustmentInput,
  createdBy: string,
): Promise<BalanceAdjustment> {
  const id = await recordBalanceCheck(db, {
    account: input.account,
    occurredOn: input.occurredOn,
    actualFils: bhdToFils(input.actualBhd),
    affectsPl: input.affectsPl,
    note: input.note,
    actor: createdBy,
  });

  const adjustment = await getBalanceAdjustment(db, id);
  if (!adjustment) throw new Error("Adjustment not found after recording");
  return adjustment;
}

export async function getAllBalanceAdjustments(
  db: SupabaseClient,
): Promise<BalanceAdjustment[]> {
  return listBalanceAdjustments(db);
}

/**
 * Delete a balance check and reverse its posted movement, together.
 *
 * Was two calls: a failure between them left the movement reversed with the
 * check still claiming it, or the other way round.
 */
export async function removeBalanceAdjustment(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  await deleteBalanceCheck(db, id);
}

/**
 * Balance of one account for the adjust form's preview, as of a date.
 *
 * The form shows the figure the check will actually be measured against, so a
 * backdated count is compared with what the books said then. Without a date it
 * gives today's balance.
 */
export async function getAccountBalance(
  db: SupabaseClient,
  account: CashAccount,
  asOf?: string,
): Promise<number> {
  if (asOf) return getBalanceAsOf(db, account, asOf);
  return account === "register" ? getRegisterBalance(db) : getBankBalance(db);
}

/**
 * Delete a movement from the Cash Log.
 *
 * Only a MANUAL movement may be deleted here. A movement that carries a
 * `source_type` belongs to a source record — an expense, a purchase payment, a
 * closing's cash-in, a transfer leg — and that record is the only thing that
 * may reverse it. Deleting one directly leaves the source saying money moved
 * while the ledger says it never did, and nothing in either place records that
 * they disagree.
 *
 * This is how 20.000 BHD went missing from the register: an approved worker
 * withdrawal's movement was removed from the Cash Log, so the withdrawal still
 * exists and the till still shows the cash. `deleteCashMovementsBySource`
 * filters on both source_type and source_id, so the void of a duplicate
 * submission could not have caused it — only an unguarded delete could.
 */
export async function removeCashMovement(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  const movement = await getCashMovement(db, id);
  if (!movement) throw new Error("Cash movement not found");

  if (movement.sourceType) {
    throw new Error(
      `This movement was posted by a ${describeSource(movement.sourceType)} and ` +
        "cannot be deleted from the Cash Log. Reverse it on that record instead, " +
        "so both sides stay in step.",
    );
  }

  return deleteCashMovement(db, id);
}

/** Source types in owner-facing words, for the refusal message above. */
function describeSource(sourceType: string): string {
  const names: Record<string, string> = {
    expense: "recorded expense",
    purchase_payment: "purchase payment",
    register_cash_out: "register cash-out",
    daily_closing: "daily closing",
    settlement: "settlement",
    settlement_payout: "settlement payout",
    // No row in production carries this and the path that made one is deleted
    // (B4-1), but the guard should still name it in words if one ever turns up.
    settlement_reconcile: "settlement reconciliation",
    balance_adjustment: "balance check",
    cash_transfer: "register-to-bank transfer",
    opening_balance: "opening balance",
    owner_capital: "owner money record",
  };
  return names[sourceType] ?? sourceType.replace(/_/g, " ");
}

// ---------- Purchases (payables) --------------------------------------------

/** Approved purchases (the confirmed money-out ledger). */
export async function getApprovedPurchases(
  db: SupabaseClient,
): Promise<Purchase[]> {
  const all = await listPurchases(db);
  return all.filter((p) => p.status === "approved");
}

/**
 * Money the shop still owes: any live purchase (ordered, received, or approved)
 * that is not yet paid. An order placed on credit is a payable immediately —
 * it does not have to be received first.
 */
/**
 * Everything owed and not yet paid — unpaid purchases AND unpaid expenses.
 *
 * It used to be purchases alone, so an unpaid bill appeared in no total
 * anywhere: not in Money Out, not in the cash-flow projection's outgoings, not
 * on the overview's payables tile. B2-5 gave expenses a real unpaid state (a
 * NULL `paid_on`, with no cash movement posted); this reads it.
 *
 * A purchase's due date is its own `dueOn` where it has one. A purchase with no
 * due date is still owed — it is simply not yet known when — and is kept rather
 * than dropped or given an invented date.
 */
export async function getPayables(db: SupabaseClient): Promise<Payable[]> {
  const [purchases, expenses, suppliers] = await Promise.all([
    listPurchases(db),
    listUnpaidExpenses(db),
    listSuppliers(db),
  ]);

  // The supplier name is resolved here rather than left to the caller, so that
  // "what do I owe" has one complete answer instead of a list the page has to
  // finish assembling.
  const supplierNames = new Map(suppliers.map((sup) => [sup.id, sup.name]));

  const unpaidPurchases: Payable[] = purchases
    .filter((p) => p.status !== "voided" && !p.isPaid)
    .map((p) => ({
      kind: "purchase" as const,
      id: p.id,
      label: p.supplierId
        ? supplierNames.get(p.supplierId) ?? "Unknown supplier"
        : "Cash purchase",
      totalFils: p.totalFils,
      // When the goods landed if they have, otherwise when the order was
      // placed. Never `created_at`: that is when the row was typed, which on a
      // backdated entry is the wrong period.
      recognisedOn: p.receivedOn ?? p.purchasedOn,
      dueOn: p.dueDate,
      method: p.paidMethod ?? null,
      /*
       * An approved purchase has been through the owner's cost check; anything
       * else carries whatever price was entered at the door, or none.
       *
       * Note what this does NOT do: the filter above is unchanged, so no row
       * enters or leaves the owed total and no audited figure moves by a fil.
       */
      costConfirmed: p.status === "approved",
    }));

  const unpaidExpenses: Payable[] = expenses.map((e) => ({
    kind: "expense" as const,
    id: e.id,
    label: e.note?.trim() || "Expense",
    totalFils: e.totalFils,
    recognisedOn: e.recognisedOn,
    dueOn: e.dueOn,
    method: e.method,
    // An expense is entered by the owner at its real amount; there is no
    // review step in which the figure could still change.
    costConfirmed: true,
  }));

  return [...unpaidPurchases, ...unpaidExpenses];
}

/** Payables grouped by how late they are, as at the shop's today. */
export async function getPayablesAgeing(
  db: SupabaseClient,
): Promise<PayableAgeing> {
  return ageingOf(await getPayables(db), todayInBahrain());
}

/**
 * Mark an unpaid expense paid.
 *
 * A narrow wrapper over the same atomic `updateExpenseWithMovement` that an
 * edit uses, carrying the expense's existing values through unchanged. Not a
 * second way to pay something: paying is an edit that fills in `paid_on`, and
 * routing it through one function is what keeps the movement and the record in
 * step.
 *
 * The method can change here, because how a bill is actually settled is often
 * not known when it is recorded — and changing it moves which account is
 * debited, which is the September fault this whole phase exists for.
 */
export async function payExpense(
  db: SupabaseClient,
  id: string,
  input: ExpensePayInput,
  actor: string,
): Promise<ExpenseWithLines> {
  const existing = await getExpense(db, id);
  if (!existing) throw new Error("Expense not found");
  if (existing.paidOn !== null) throw new Error("Expense is already paid");

  const method = input.method ?? existing.method;
  const account = expenseMethodToAccount(method);

  await updateExpenseWithMovement(db, id, {
    recognisedOn: existing.recognisedOn,
    dueOn: existing.dueOn,
    paidOn: input.paidOn,
    method,
    account,
    note: existing.note ?? undefined,
    totalFils: existing.totalFils,
    movementReason: expenseMovementReason(method),
    lines: existing.lines.map((l) => ({
      category: l.category,
      amountFils: l.amountFils,
      description: l.description ?? undefined,
    })),
    actor,
  });

  const updated = await getExpense(db, id);
  if (!updated) throw new Error("Expense not found after payment");
  return updated;
}

/**
 * Owner-only payment of a purchase at any stage — prepay an order, pay on
 * delivery, or settle a credit tab. Cash leaves the account the instant this
 * runs (posted to the ledger), so it can be paid before the goods arrive.
 */
export async function payPurchase(
  db: SupabaseClient,
  id: string,
  input: PurchasePayInput,
  createdBy: string,
): Promise<void> {
  const purchase = await getPurchase(db, id);
  if (!purchase) throw new Error("Purchase not found");
  if (purchase.status === "voided") throw new Error("Purchase is cancelled");
  if (purchase.paidOn !== null || purchase.isPaid) {
    throw new Error("Purchase is already paid");
  }

  const paidOn = input.paidOn ?? todayInBahrain();
  await markPurchasePaid(db, id, input.paidMethod, paidOn);

  const account = input.paidMethod === "cash" ? "register" : "bank";
  if (purchase.totalFils > 0) {
    await insertCashMovement(db, {
      direction: "out",
      reason: "Purchase payment",
      amountFils: purchase.totalFils,
      method: input.paidMethod === "cash" ? "Cash" : "Bank transfer",
      occurredOn: paidOn,
      affectsPl: false,
      account,
      sourceType: "purchase_payment",
      sourceId: id,
      createdBy,
    });
  }
}

// ---------- Recurring / upcoming costs --------------------------------------

export async function recordRecurringCost(
  db: SupabaseClient,
  input: RecurringCostCreateInput,
  createdBy: string,
): Promise<RecurringCost> {
  return insertRecurringCost(db, {
    name: input.name,
    costType: input.costType,
    amountFils: bhdToFils(input.amountBhd),
    frequency: input.frequency,
    nextDueDate: input.nextDueDate,
    defaultMethod: input.defaultMethod,
    createdBy,
  });
}

export async function getAllRecurringCosts(
  db: SupabaseClient,
): Promise<RecurringCost[]> {
  return listRecurringCosts(db);
}

export async function removeRecurringCost(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  return deleteRecurringCost(db, id);
}

/** Advance an ISO date by N steps of a recurring frequency. */
function advanceDueDate(
  isoDate: string,
  frequency: RecurringCost["frequency"],
  steps = 1,
): string {
  const d = new Date(isoDate + "T00:00:00Z");
  if (frequency === "Weekly") {
    d.setUTCDate(d.getUTCDate() + 7 * steps);
  } else if (frequency === "Monthly") {
    d.setUTCMonth(d.getUTCMonth() + steps);
  }
  return d.toISOString().split("T")[0];
}

/**
 * Mark a recurring cost paid, optionally covering several upcoming periods at
 * once (e.g. rent paid a quarter ahead).
 *
 * The money really leaves now, so the cash-out is dated today. But each period
 * is booked as its own expense dated to that period's due date, so monthly P&L
 * stays even instead of lumping a whole quarter into one month. The next due
 * date then advances by however many periods were covered.
 *
 * Only Weekly/Monthly can cover more than one period; One-time and On-invoice
 * are always a single payment (One-time also deactivates).
 */
export async function markRecurringPaid(
  db: SupabaseClient,
  id: string,
  periods: number,
  createdBy: string,
  /**
   * How it was paid this time. The cost's `defaultMethod` is a planning field —
   * what the owner usually pays it with — and used to route the money silently.
   * This lets the payment say what actually happened without editing the plan.
   */
  methodOverride?: string,
): Promise<void> {
  const cost = await getRecurringCost(db, id);
  if (!cost) throw new Error("Recurring cost not found");

  const recurs = cost.frequency === "Weekly" || cost.frequency === "Monthly";
  const count = recurs ? Math.max(1, Math.floor(periods)) : 1;

  const method = methodOverride ?? cost.defaultMethod;
  const account = expenseMethodToAccount(method);
  // The shop's own date, not the server's UTC date: before 03:00 Bahrain time
  // UTC is still on yesterday, which dated the cash-out a day early.
  const paidToday = todayInBahrain();

  for (let k = 0; k < count; k++) {
    // Period k is booked at its own due date; the cash still leaves today.
    const periodDate =
      k === 0 ? cost.nextDueDate : advanceDueDate(cost.nextDueDate, cost.frequency, k);

    const { record: expense } = await insertExpense(db, {
      // Three distinct facts, no longer collapsed into one date. Period k is
      // recognised in its own month and was due on its own date; the cash left
      // today, whenever that is. These used to disagree by construction —
      // 865,000 fils of bank outflow on 2026-11-09 covered periods from
      // 2026-08-16 to 2026-11-01 — because the P&L read the period while the
      // cash log read "today". Both are now recorded, so neither has to lie.
      recognisedOn: periodDate,
      dueOn: periodDate,
      paidOn: paidToday,
      method,
      account,
      note:
        count > 1
          ? `${cost.name} (recurring — period ${k + 1} of ${count})`
          : `${cost.name} (recurring)`,
      totalFils: cost.amountFils,
      createdBy,
      lines: [
        {
          category: cost.costType,
          amountFils: cost.amountFils,
          description: cost.frequency,
        },
      ],
    });

    if (cost.amountFils > 0) {
      await insertCashMovement(db, {
        direction: "out",
        reason: expenseMovementReason(method),
        amountFils: cost.amountFils,
        method,
        occurredOn: paidToday,
        affectsPl: true,
        account,
        sourceType: "expense",
        sourceId: expense.id,
        createdBy,
      });
    }
  }

  if (cost.frequency === "One-time") {
    await updateRecurringCost(db, id, { active: false });
  } else if (recurs) {
    await updateRecurringCost(db, id, {
      nextDueDate: advanceDueDate(cost.nextDueDate, cost.frequency, count),
    });
  }
}

// ---------- Settlements -----------------------------------------------------

export async function recordSettlement(
  db: SupabaseClient,
  input: SettlementCreateInput,
  createdBy: string,
): Promise<Settlement> {
  return insertSettlement(db, {
    channel: input.channel,
    platform: input.platform,
    periodLabel: input.periodLabel,
    salesDate: input.salesDate,
    expectedFils: bhdToFils(input.expectedBhd),
    accruedFeeFils:
      input.feeBhd === undefined ? undefined : bhdToFils(input.feeBhd),
    note: input.note,
    createdBy,
  });
}

export async function getAllSettlements(
  db: SupabaseClient,
): Promise<Settlement[]> {
  return listSettlements(db);
}

/**
 * `confirmSettlement` and `reconcileSettlements` lived here, and they are gone.
 *
 * Between them they were the intended way to retire an accrual: confirm one day
 * against a received amount, or spread a lump sum across several days in
 * proportion to what each expected. No screen ever called either — both were
 * reachable only by hand-written HTTP — while the owner used the pooled payment
 * ledger, which never touched `settlements`. That is how 560 of 561 accrued
 * days read `pending` with 4.9 of 5.56 million fils already in the bank.
 *
 * Retiring now happens where the money is recorded: `recordPayout` and
 * `recordCommission` allocate against the outstanding days. Proportional
 * spreading went with them — it invented a correspondence between a lump sum
 * and the days inside it, where oldest-first invents nothing and is how a
 * receivable actually clears.
 */

/**
 * Delete an accrued day.
 *
 * Refuses a day money has been allocated to: the receipt is the record to
 * correct, not the accrual behind it. Reverses the per-settlement bank cash-in
 * that the retired confirm path used to post — the old version deleted the row
 * and left that money in the bank unexplained.
 */
export async function removeSettlement(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  return deleteSettlementAtomic(db, id);
}

// ---------- Settlement payments ledger (card + delivery) --------------------
//
// Card / delivery payouts arrive in lump sums with no per-day breakdown, so
// the owner tracks a running total per channel instead of settling day-by-day:
//   still owed = should have (pooled pending expected) − received − commission.
// A payout records money that arrived (posts a bank cash-in); a commission
// records the fee the provider kept (no cash moves). Both draw down still-owed.

/**
 * Record a payout received: post the money into the bank, and retire the
 * accrued days it paid for.
 *
 * `unallocatedFils` is money this payout could not place against any
 * outstanding day. Nearly always zero. When it is not, something is wrong —
 * an accrual is missing, this payout is a duplicate, or the platform paid ahead
 * — and the caller shows it rather than discarding it. Silently absorbing it is
 * how a receivable stops reconciling.
 */
export async function recordPayout(
  db: SupabaseClient,
  input: SettlementPayoutInput,
  createdBy: string,
): Promise<{ payment: SettlementPayment; unallocatedFils: number }> {
  const amountFils = bhdToFils(input.amountBhd);
  const { record: payment, replayed } = await insertSettlementPayment(db, {
    channel: input.channel,
    platform: input.platform ?? null,
    kind: "payout",
    amountFils,
    receivedOn: input.receivedOn,
    note: input.note ?? null,
    reference: input.reference ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    createdBy,
  });

  // A replay means this submission was already processed: its bank cash-in is
  // posted and its days are retired. Doing either again is the double-credit
  // the key exists to prevent, so the first attempt's payment is returned
  // untouched.
  if (replayed) return { payment, unallocatedFils: 0 };

  if (amountFils > 0) {
    await insertCashMovement(db, {
      direction: "in",
      reason: `Settlement payout — ${input.platform ?? input.channel}`,
      amountFils,
      method: "Bank transfer",
      occurredOn: input.receivedOn,
      affectsPl: false,
      account: "bank",
      sourceType: "settlement_payout",
      sourceId: payment.id,
      createdBy,
    });
  }

  const unallocatedFils = await allocateSettlementPayment(
    db,
    payment.id,
    createdBy,
    input.settlementIds,
  );

  return { payment, unallocatedFils };
}

/**
 * Record a charge the provider kept. No cash moves — the money never arrived.
 *
 * It retires the accrued days it was kept from, but only when it is additional
 * to what those days already net off: a card processing fee is (card accrues
 * gross), a delivery per-order commission is not (the delivery accrual is
 * already net of it). `feeReachesPl` decides, and the same answer governs the
 * P&L — so a charge cannot both reduce profit and leave the receivable alone,
 * nor the reverse.
 */
export async function recordCommission(
  db: SupabaseClient,
  input: SettlementCommissionInput,
  createdBy: string,
): Promise<{ payment: SettlementPayment; unallocatedFils: number }> {
  const { record, replayed } = await insertSettlementPayment(db, {
    channel: input.channel,
    platform: input.platform ?? null,
    kind: "commission",
    amountFils: bhdToFils(input.amountBhd),
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    feeType: input.feeType ?? null,
    feeKind: input.feeKind,
    invoiceId: input.invoiceId ?? null,
    note: input.note ?? null,
    reference: input.reference ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    createdBy,
  });
  if (replayed) return { payment: record, unallocatedFils: 0 };

  const unallocatedFils = await allocateSettlementPayment(
    db,
    record.id,
    createdBy,
  );
  return { payment: record, unallocatedFils };
}

/**
 * Delete a ledger entry, un-retire the days it paid for, and reverse its bank
 * cash-in — in one transaction (B0).
 *
 * Three writes that must not split. The old version did them as separate calls
 * with the delete first, so a failure afterwards left the money in the bank and
 * the days marked received with no record behind them.
 */
export async function removeSettlementPayment(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  await deleteSettlementPaymentAtomic(db, id);
}

/**
 * Build the per-channel settlement ledgers for a period.
 *
 * Two kinds of figure, deliberately kept apart:
 *
 *   BALANCES — accrued, received, kept and still owed AS AT the end of the
 *   period. A receivable is a position carried forward from every sale ever
 *   made, so narrowing it to a month would turn "Talabat owes you 500" into
 *   "Talabat owes you whatever this month's sales were", which is not the same
 *   claim and is not true.
 *
 *   FLOWS — what accrued, arrived and was kept INSIDE the period. These are the
 *   month's activity, and they are what a dated table should show.
 *
 * With no period the balances are as at today and the flows cover everything,
 * which is what the Money overview wants.
 */
export async function getSettlementLedgers(
  db: SupabaseClient,
  period?: Period,
): Promise<SettlementLedger[]> {
  const asOf = period?.toInclusive ?? todayInBahrain();
  const flowFrom = period?.fromInclusive ?? "0001-01-01";
  const flowToExclusive = period ? period.toExclusive : addDays(asOf, 1);

  const [settlements, payments] = await Promise.all([
    listSettlementsThrough(db, asOf),
    listSettlementPaymentsThrough(db, asOf),
  ]);

  const key = (channel: LedgerChannel, platform: string | null) =>
    `${channel}::${platform ?? ""}`;

  const ledgers = new Map<string, SettlementLedger>();
  const ensure = (channel: LedgerChannel, platform: string | null) => {
    const k = key(channel, platform);
    let l = ledgers.get(k);
    if (!l) {
      l = {
        channel,
        platform,
        shouldHaveFils: 0,
        receivedFils: 0,
        commissionFils: 0,
        stillOwedFils: 0,
        outstandingDays: [],
        periodAccruedFils: 0,
        periodReceivedFils: 0,
        periodCommissionFils: 0,
        asOf,
        payments: [],
      };
      ledgers.set(k, l);
    }
    return l;
  };

  const isLedgerChannel = (c: string): c is LedgerChannel =>
    c === "card" || c === "delivery" || c === "benefitpay";

  // Accrued, and what is left on each day after the receipts that retired it.
  //
  // `stillOwedFils` used to be `pooled pending expected − payouts −
  // commissions`: a subtraction across three independent totals, which is why
  // it could be right in aggregate while every day said `pending`, and why a
  // delivery day was reduced twice by a commission its accrual already netted
  // off. It is now the sum of what is outstanding on each individual day, which
  // is also the list the owner can act on.
  for (const settle of settlements) {
    if (!isLedgerChannel(settle.channel)) continue;
    const platform = settle.channel === "delivery" ? settle.platform : null;
    const l = ensure(settle.channel, platform);
    l.shouldHaveFils += settle.expectedFils;

    const outstandingFils = settle.expectedFils - settle.retiredFils;
    if (outstandingFils > 0) {
      l.stillOwedFils += outstandingFils;
      l.outstandingDays.push({
        settlementId: settle.id,
        salesDate: settle.salesDate,
        expectedFils: settle.expectedFils,
        retiredFils: settle.retiredFils,
        outstandingFils,
        ageDays: daysInclusive(settle.salesDate, asOf) - 1,
      });
    }

    if (
      settle.salesDate >= flowFrom &&
      settle.salesDate < flowToExclusive
    ) {
      l.periodAccruedFils += settle.expectedFils;
    }
  }

  // Received and kept, from the recorded entries. A payout is dated by the day
  // the money arrived; a commission by its invoice period, apportioned so a fee
  // straddling the period edge is split rather than handed to one side.
  for (const p of payments) {
    const platform = p.channel === "delivery" ? p.platform : null;
    const l = ensure(p.channel, platform);
    const window = paymentWindow(p);

    if (p.kind === "payout") {
      l.receivedFils += p.amountFils;
      if (window.from >= flowFrom && window.from < flowToExclusive) {
        l.periodReceivedFils += p.amountFils;
        l.payments.push(p);
      }
    } else {
      l.commissionFils += p.amountFils;
      if (period) {
        const share = apportionToPeriod(p.amountFils, window, period);
        l.periodCommissionFils += share;
        if (share !== 0) l.payments.push(p);
      } else {
        l.periodCommissionFils += p.amountFils;
        l.payments.push(p);
      }
    }
  }

  for (const l of ledgers.values()) {
    // Oldest first: the one at the top is the one to ask about.
    l.outstandingDays.sort((a, b) => a.salesDate.localeCompare(b.salesDate));
    l.payments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  return [...ledgers.values()].sort(
    (a, b) =>
      a.channel.localeCompare(b.channel) ||
      (a.platform ?? "").localeCompare(b.platform ?? ""),
  );
}

/**
 * Projected cash: what's in the till now (cash log net), plus money owed to us
 * by providers, minus what we owe suppliers (payables). Cash flow follows money
 * received/paid — not sales dates.
 *
 * Settlement pending amounts no longer self-clear (they're the pooled "should
 * have" for each channel's ledger), so we swap their gross pending sum for the
 * net still-owed from the ledgers.
 */
export async function getCashFlowProjection(
  db: SupabaseClient,
): Promise<CashFlowProjection> {
  const [availableNowFils, ledgers, payables] = await Promise.all([
    getCashPosition(db),
    getSettlementLedgers(db),
    getPayables(db),
  ]);

  // Every settlement channel is a ledger channel — the table's own CHECK says
  // so — so this was `allPending − ledgerPending + ledgerOwed`, where the first
  // two cancelled by construction. Summing what is outstanding on each day says
  // the same thing without the cancellation, and without needing the gross
  // pending total that made the old figure read as a 5,558 BHD receivable.
  const expectedIncomingFils = ledgers.reduce(
    (sum, l) => sum + l.stillOwedFils,
    0,
  );

  const upcomingOutgoingFils = payables.reduce(
    (sum, p) => sum + p.totalFils,
    0,
  );

  return {
    availableNowFils,
    expectedIncomingFils,
    upcomingOutgoingFils,
    projectedFils:
      availableNowFils + expectedIncomingFils - upcomingOutgoingFils,
  };
}

// ---------- Opening balances ------------------------------------------------

/**
 * What each account held before the ledger began.
 *
 * Returned for both accounts whether or not one is recorded, so the UI can say
 * "no opening balance" as a fact rather than rendering an empty list that could
 * equally mean the query failed.
 */
export async function getOpeningBalances(
  db: SupabaseClient,
): Promise<{ register: OpeningBalance | null; bank: OpeningBalance | null }> {
  const all = await listOpeningBalances(db);
  return {
    register: all.find((o) => o.account === "register") ?? null,
    bank: all.find((o) => o.account === "bank") ?? null,
  };
}

/**
 * Set or replace an account's opening balance.
 *
 * The amount is signed and may be zero. Zero is meaningful and not the same as
 * no opening balance: it records that the owner checked and the account started
 * empty — the same distinction B2-6 preserves for a legitimate zero cash count.
 */
export async function setOpeningBalance(
  db: SupabaseClient,
  input: OpeningBalanceInput,
  createdBy: string,
): Promise<string> {
  return recordOpeningBalance(db, {
    account: input.account,
    effectiveOn: input.effectiveOn,
    amountFils: bhdToFils(input.amountBhd),
    note: input.note ?? null,
    actor: createdBy,
  });
}

/** Remove an opening balance and reverse the movement it posted. */
export async function removeOpeningBalance(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  return deleteOpeningBalance(db, id);
}

// ---------- Owner capital ---------------------------------------------------

/**
 * Every classified movement of the owner's own money, newest first.
 *
 * Only what the owner has classified. The shop's existing 517.060 BHD of
 * injections are still three manual movements whose only type is the free-text
 * word "Owner injection": reclassifying them from here would be a historical
 * correction, which needs the owner's approval, and doing it by string match
 * would be guessing at what the roadmap says must be decided per record.
 * `getUnclassifiedMovements` is how the owner does it themselves.
 */
export async function getOwnerCapital(
  db: SupabaseClient,
): Promise<OwnerCapitalEntry[]> {
  return listOwnerCapital(db);
}

/** Contributions, withdrawals and the net of the two. */
export async function getCapitalPosition(
  db: SupabaseClient,
): Promise<CapitalPosition> {
  return capitalPositionOf(await listOwnerCapital(db));
}

/**
 * How much of the money put into the shop has left the accounts.
 *
 * Read together the figures answer a question the Money page could not: the
 * owner has put in X, the accounts hold Y, so X − Y has gone into stock, into
 * sales the apps have not paid for, and into losses.
 */
export async function getCapitalOverview(db: SupabaseClient): Promise<{
  position: CapitalPosition;
  totalMoneyFils: number;
  openingBalanceFils: number;
  fundingGapFils: number;
}> {
  const [entries, balances, opening] = await Promise.all([
    listOwnerCapital(db),
    getAccountBalances(db),
    listOpeningBalances(db),
  ]);
  const position = capitalPositionOf(entries);
  const totalMoneyFils =
    balances.registerBalanceFils + balances.bankBalanceFils;
  const openingBalanceFils = opening.reduce((sum, o) => sum + o.amountFils, 0);
  return {
    position,
    totalMoneyFils,
    openingBalanceFils,
    fundingGapFils: fundingGapFils({
      netCapitalFils: position.netFils,
      openingBalanceFils,
      totalMoneyFils,
    }),
  };
}

/**
 * Manual movements carrying no classification — candidates for owner capital.
 *
 * Deliberately not filtered by what the reason says. Matching 'Owner injection'
 * would miss 'owner injection' and a typo, and would wrongly claim a movement
 * the owner never meant as capital; requirement 4 is explicit that this kind of
 * reclassification is decided one record at a time, not guessed in bulk. There
 * are five such movements in the live data, so the complete list is also the
 * short one.
 *
 * A movement marked as affecting the P&L is left out, because classifying one
 * is refused: capital is not trading, and the flag has to come off first.
 */
export async function getUnclassifiedMovements(
  db: SupabaseClient,
): Promise<CashMovement[]> {
  const all = await listCashMovements(db);
  return all.filter((m) => m.sourceType === null && !m.affectsPl);
}

// ---------- Period close and lock -------------------------------------------

/**
 * What the books are closed through, and every close and re-open that got
 * there.
 *
 * The current state is the most recent record. Nothing is derived from the
 * dates themselves: closing through March and then re-opening to February
 * leaves February, so a re-opening has to be able to win over an earlier
 * record with a later date.
 */
export async function getPeriodLockState(
  db: SupabaseClient,
): Promise<PeriodLockState> {
  const history = await listPeriodLocks(db);
  return {
    lockedThrough: history[0]?.lockedThrough ?? null,
    history,
  };
}

/**
 * Close the books through a date, or re-open every period.
 *
 * This records the decision; the rule itself lives on the ledger tables as
 * triggers. A guard in this layer would have to be remembered by every path
 * that writes a dated row — the expense edit, the purchase correction, the
 * count, the cost restatement, the commission recompute — and the first one
 * that forgot would move a closed month quietly, which is the failure mode this
 * whole remediation is about.
 */
export async function closePeriod(
  db: SupabaseClient,
  input: PeriodLockInput,
  actor: string,
): Promise<string> {
  const note = input.note ?? null;
  return input.lockedThrough === null
    ? clearPeriodLock(db, note, actor)
    : setPeriodLock(db, input.lockedThrough, note, actor);
}

// ---------- Bank reconciliation ---------------------------------------------

/**
 * Everything needed to reconcile one account to one statement date.
 *
 * Three figures kept apart: what the books say, what the bank has confirmed,
 * and the items in between. "Adjust Balances" has only the first and the
 * owner's count, so a difference can only be absorbed — which is how 174.099
 * BHD became the whole of the Profit report's "other P&L" line, 171.771 of it
 * against a note naming a 170.000 bill and leaving 1.771 unexplained by its own
 * author.
 *
 * `asOf` is given, never read from the clock. A statement dated the 17th has to
 * be compared with the 17th, and measuring a past statement against today's
 * balance is the bug B2-6 fixed in the balance check.
 */
export async function getReconciliationWorksheet(
  db: SupabaseClient,
  account: CashAccount,
  asOf: string,
): Promise<ReconciliationWorksheet> {
  const [movements, signoffs] = await Promise.all([
    listCashMovements(db),
    listBankReconciliations(db),
  ]);

  const computed = reconciliationOf({ movements, account, asOf });
  const last = signoffs.find((r) => r.account === account) ?? null;

  // The drift is measured at the SIGN-OFF's own date, not at `asOf`: the
  // question is whether that conclusion still holds, and comparing it with a
  // different date's figures would report a difference for every later day.
  const drift = last
    ? driftOf(
        last,
        reconciliationOf({ movements, account, asOf: last.asOf }),
      )
    : null;

  return {
    account,
    asOf,
    bookBalanceFils: computed.bookBalanceFils,
    clearedBalanceFils: computed.clearedBalanceFils,
    cleared: computed.cleared,
    outstanding: computed.outstanding,
    outstandingNetFils: computed.outstandingNetFils,
    last,
    drift,
  };
}

/** Every sign-off, newest statement first. */
export async function getBankReconciliations(
  db: SupabaseClient,
): Promise<BankReconciliation[]> {
  return listBankReconciliations(db);
}

/**
 * Mark the statement's movements cleared and record the sign-off.
 *
 * Posts no cash movement, deliberately. A residue is for the owner to explain:
 * record the transaction the bank shows and the books do not, tick off more
 * lines, or — last — absorb it through the balance-adjustment path, which
 * already asks for the date and whether it hits the P&L. A reconciliation that
 * absorbed its own residue would be the feature it replaces.
 */
export async function completeReconciliation(
  db: SupabaseClient,
  input: ReconciliationInput,
  actor: string,
): Promise<string> {
  return completeBankReconciliation(db, {
    account: input.account,
    asOf: input.asOf,
    statementBalanceFils: bhdToFils(input.statementBalanceBhd),
    clearMovementIds: input.clearMovementIds,
    note: input.note ?? null,
    actor,
  });
}

/** Take a clearing mark back off one movement. */
export async function unclearMovement(
  db: SupabaseClient,
  movementId: string,
): Promise<void> {
  return unclearCashMovement(db, movementId);
}

/**
 * Remove a sign-off, keeping every clearing mark it made.
 *
 * Those marks record what the bank showed. Un-clearing them because the
 * conclusion was withdrawn would throw away the work rather than the
 * conclusion — the same reason removing an owner-capital label keeps its cash
 * movement.
 */
export async function removeReconciliation(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  return deleteBankReconciliation(db, id);
}

/** Record money the owner put in or took out, with its ledger movement. */
export async function recordOwnerCapital(
  db: SupabaseClient,
  input: OwnerCapitalInput,
  createdBy: string,
): Promise<string> {
  return recordOwnerCapitalEntry(db, {
    kind: input.kind,
    account: input.account,
    amountFils: bhdToFils(input.amountBhd),
    occurredOn: input.occurredOn,
    note: input.note ?? null,
    actor: createdBy,
  });
}

/**
 * Label a movement that is already recorded as owner capital.
 *
 * Takes no amount, date, account or kind: all four come from the movement
 * itself, so the label cannot disagree with the money. Posts nothing and
 * deletes nothing — the money moved when it moved, and is already in every
 * balance and every closed month.
 */
export async function classifyMovementAsCapital(
  db: SupabaseClient,
  movementId: string,
  input: CapitalClassifyInput,
  actor: string,
): Promise<string> {
  return classifyCashMovementAsCapital(
    db,
    movementId,
    input.note ?? null,
    actor,
  );
}

/**
 * Remove a capital entry.
 *
 * If it posted its own movement, that goes too. If it only labelled a movement
 * that was already there, the movement stays and loses its label: the money
 * genuinely moved, and removing a label must never destroy a recorded payment.
 */
export async function removeOwnerCapital(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  return deleteOwnerCapitalEntry(db, id);
}

// ---------- Overview summary ------------------------------------------------

/**
 * This month, in Bahrain.
 *
 * The UTC month is the shop's month for all but three hours a day, and in those
 * three hours on the 1st every figure on the overview belonged to last month.
 */
function monthBounds(): { from: string; to: string } {
  const { fromInclusive, toExclusive } = monthBoundsOf(todayInBahrain());
  return { from: fromInclusive, to: toExclusive };
}

/**
 * Just the two account balances.
 *
 * Forms that move money out of an account have to show what it holds now and
 * what it will hold afterwards, and they live on pages that do not need the rest
 * of `getMoneySummary`. Pages call this instead of reaching into
 * `src/repositories/` themselves, which the layering rule forbids.
 */
export async function getAccountBalances(
  db: SupabaseClient,
): Promise<{ registerBalanceFils: number; bankBalanceFils: number }> {
  const [registerBalanceFils, bankBalanceFils] = await Promise.all([
    getRegisterBalance(db),
    getBankBalance(db),
  ]);
  return { registerBalanceFils, bankBalanceFils };
}

export async function getMoneySummary(
  db: SupabaseClient,
): Promise<MoneySummary> {
  const { from, to } = monthBounds();

  const [
    registerBalanceFils,
    bankBalanceFils,
    payables,
    expensesMonthFils,
    approvedPurchases,
    capital,
  ] = await Promise.all([
    getRegisterBalance(db),
    getBankBalance(db),
    getPayables(db),
    sumExpensesBetween(db, from, to),
    getApprovedPurchases(db),
    listOwnerCapital(db),
  ]);

  const totalMoneyFils = registerBalanceFils + bankBalanceFils;
  const payablesFils = payables.reduce((sum, p) => sum + p.totalFils, 0);
  const inventoryPurchasesMonthFils = approvedPurchases
    .filter((p) => p.purchasedOn >= from && p.purchasedOn < to)
    .reduce((sum, p) => sum + p.totalFils, 0);

  return {
    cashPositionFils: totalMoneyFils,
    registerBalanceFils,
    bankBalanceFils,
    totalMoneyFils,
    payablesFils,
    expensesMonthFils,
    inventoryPurchasesMonthFils,
    netCapitalFils: capitalPositionOf(capital).netFils,
  };
}

// ---------- Platform invoices -----------------------------------------------

/**
 * The platform statements, each with what has been recorded against it.
 *
 * `recordedFils` and `status` are summed from the fee entries pointing at the
 * invoice rather than stored, so they cannot drift from the entries they
 * describe. The question this answers had no answer before: "Talabat billed
 * 180.000 and I have recorded 155.000 — what is the other 25.000?"
 */
export async function getPlatformInvoices(
  db: SupabaseClient,
): Promise<PlatformInvoice[]> {
  const [invoices, payments] = await Promise.all([
    listPlatformInvoices(db),
    listSettlementPaymentsThrough(db, todayInBahrain()),
  ]);

  const byInvoice = new Map<string, SettlementPayment[]>();
  for (const p of payments) {
    if (!p.invoiceId) continue;
    const list = byInvoice.get(p.invoiceId) ?? [];
    list.push(p);
    byInvoice.set(p.invoiceId, list);
  }

  return invoices.map((inv) => {
    const entries = byInvoice.get(inv.id) ?? [];
    const recordedFils = entries.reduce((sum, e) => sum + e.amountFils, 0);
    return {
      ...inv,
      entries,
      recordedFils,
      outstandingFils: inv.totalFils - recordedFils,
      status: invoiceStatus(inv.totalFils, recordedFils),
    };
  });
}

export async function recordPlatformInvoice(
  db: SupabaseClient,
  input: PlatformInvoiceCreateInput,
  createdBy: string,
): Promise<PlatformInvoiceRow> {
  return insertPlatformInvoice(db, {
    channel: input.channel,
    platform: input.platform ?? null,
    platformId: input.platformId ?? null,
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    reference: input.reference ?? null,
    totalFils: bhdToFils(input.totalBhd),
    note: input.note ?? null,
    createdBy,
  });
}

/**
 * Delete an invoice.
 *
 * The fee entries recorded against it survive, with their link cleared: those
 * are real charges the platform made, and deleting a mistyped statement must
 * not delete them. They go back to being untied charges, which is what they
 * were before invoices existed.
 */
export async function removePlatformInvoice(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  return deletePlatformInvoice(db, id);
}
