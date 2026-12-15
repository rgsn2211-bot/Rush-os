import type {
  FeeKind,
  InvoiceStatus,
} from "@/lib/calculations/settlement-fees";
/** Owner-only financial domain types (Money module). All money is integer fils. */

export type PaymentMethod = "Cash" | "Card" | "Bank transfer" | "BenefitPay";

export const PAYMENT_METHODS: PaymentMethod[] = [
  "Cash",
  "Card",
  "Bank transfer",
  "BenefitPay",
];

/**
 * The ONE expense-category vocabulary, shared by manual expenses and recurring
 * costs.
 *
 * There used to be two disjoint lists: `EXPENSE_CATEGORIES` (Utilities,
 * Maintenance, Cleaning, Marketing, Transport, Other) for the manual expense
 * form, and `RECURRING_TYPES` (Rent, Salaries, Supplier, Subscription,
 * Installment, Other) for recurring costs. `markRecurringPaid` writes a
 * recurring cost's `cost_type` straight into `expense_lines.category`, so the
 * expenses table ended up holding values from both — and the manual form could
 * not offer, or correct, any of the five it did not know about.
 *
 * That is not theoretical: 3,380,000 of 4,411,256 fils of expense lines sit in
 * Rent and Salaries, so three quarters of the shop's spending was in categories
 * the expense form could not even display. A salary filed under Rent (audit
 * finding A3, 250,000 fils a month) was therefore uncorrectable through the
 * edit path, because the right answer was not in the dropdown.
 *
 * Order matters: the recurring/fixed categories come first so the recurring
 * form's default (`[0]`, "Rent") is unchanged by the merge. The manual expense
 * form deliberately has NO default — see `expense-form.tsx`.
 */
export const EXPENSE_CATEGORIES = [
  "Rent",
  "Salaries",
  "Supplier",
  "Subscription",
  "Installment",
  "Utilities",
  "Maintenance",
  "Cleaning",
  "Marketing",
  "Transport",
  "Other",
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export interface ExpenseLine {
  id: string;
  expenseId: string;
  category: string;
  amountFils: number;
  description: string | null;
  createdAt: string;
}

export interface Expense {
  id: string;
  /** Which P&L period this cost belongs to. The Profit Report keys on this. */
  recognisedOn: string;
  /** When the bill falls due, for ageing. Null when paid on the spot. */
  dueOn: string | null;
  /**
   * When the money actually left an account. Null means unpaid, so no cash
   * movement exists. Never set to the recognition period to make the two agree:
   * paying arrears in November means the cash left in November.
   */
  paidOn: string | null;
  method: string;
  account: CashAccount;
  note: string | null;
  receiptPath: string | null;
  totalFils: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseWithLines extends Expense {
  lines: ExpenseLine[];
}

export type CashDirection = "in" | "out";

/** Where the money physically sits. */
export type CashAccount = "register" | "bank";

export const CASH_ACCOUNTS: CashAccount[] = ["register", "bank"];

export interface CashMovement {
  id: string;
  direction: CashDirection;
  reason: string;
  amountFils: number;
  method: string;
  occurredOn: string;
  affectsPl: boolean;
  account: CashAccount;
  /** Feature that posted this movement (e.g. "expense"); null for manual. */
  sourceType: string | null;
  /**
   * The statement date on which the bank (or a till count) showed this
   * movement. Null means it has not been seen on a statement yet, which is
   * every movement in the books before B5-2c.
   */
  clearedOn: string | null;
  sourceId: string | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * One book-to-actual balance check. diff = actual − expected (signed);
 * a non-zero diff also posts a linked cash_movement
 * (source_type 'balance_adjustment') that brings the account to actual.
 */
export interface BalanceAdjustment {
  id: string;
  account: CashAccount;
  expectedFils: number;
  actualFils: number;
  diffFils: number;
  note: string | null;
  occurredOn: string;
  createdBy: string | null;
  createdAt: string;
}

/**
 * One act of closing or re-opening the books.
 *
 * `lockedThrough` null means nothing is closed. One row per change rather than
 * one per period: books are closed in order, so a single moving date is the
 * whole state, and re-opening is a new record rather than a deletion — the fact
 * that March was closed on the 3rd survives its re-opening on the 10th.
 */
export interface PeriodLock {
  id: string;
  lockedThrough: string | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

/** The current state of the books, with how it got there. */
export interface PeriodLockState {
  /** Everything on or before this date is closed. Null: nothing is. */
  lockedThrough: string | null;
  history: PeriodLock[];
}

/**
 * One account reconciled to one statement date.
 *
 * A sign-off, not a running figure: what the statement said, what the books
 * said, and what neither explained, as they stood at the moment it was
 * completed. Posts nothing — the point of a reconciliation is to decompose a
 * difference, and the two balance checks in the live books absorbed 174.099 BHD
 * into the P&L between them precisely because nothing could.
 */
export interface BankReconciliation {
  id: string;
  account: CashAccount;
  /** The statement's closing date. */
  asOf: string;
  /** Signed: an account can be overdrawn. */
  statementBalanceFils: number;
  bookBalanceFils: number;
  clearedBalanceFils: number;
  /** statement − cleared. Zero is a clean reconciliation. */
  unexplainedFils: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A sign-off's stored figures against the same figures recomputed now.
 *
 * Non-zero means a movement was entered or edited behind a completed
 * reconciliation — backdated before its statement date, or un-cleared after
 * it. The conclusion was reached on numbers that no longer hold, which is
 * worth saying out loud rather than quietly recomputing.
 */
export interface ReconciliationDrift {
  bookDeltaFils: number;
  clearedDeltaFils: number;
}

/** What the owner needs in front of them to reconcile an account. */
export interface ReconciliationWorksheet {
  account: CashAccount;
  asOf: string;
  /** Every movement dated up to `asOf`: the books. */
  bookBalanceFils: number;
  /** Those the bank has shown by `asOf`: what the statement should say. */
  clearedBalanceFils: number;
  /** The movements behind that figure, so a mistaken tick can be undone. */
  cleared: CashMovement[];
  /** Recorded but not yet on a statement. The legitimate part of a gap. */
  outstanding: CashMovement[];
  /** Signed net of `outstanding`; equals book − cleared. */
  outstandingNetFils: number;
  /** The most recent sign-off for this account, if there is one. */
  last: BankReconciliation | null;
  /** Set when `last` no longer agrees with the ledger it described. */
  drift: ReconciliationDrift | null;
}

/** Money the owner put in, or money the owner took out. Nothing else. */
export type OwnerCapitalKind = "contribution" | "withdrawal";

/**
 * One movement of the owner's own money into or out of the shop.
 *
 * Capital is neither income nor a cost: putting money in is not a sale and
 * taking it out is not an expense, so a capital entry never reaches the P&L.
 * The database enforces that rather than trusting the code to remember it.
 *
 * Until this type existed the only record of the owner's 517.060 BHD was the
 * free-text word "Owner injection" in a movement's reason, which nothing could
 * total and any typo could break.
 */
export interface OwnerCapitalEntry {
  id: string;
  kind: OwnerCapitalKind;
  account: CashAccount;
  /** Always positive; `kind` carries the direction. */
  amountFils: number;
  occurredOn: string;
  note: string | null;
  /**
   * True when this entry labelled a movement that was already in the ledger,
   * rather than posting one of its own. Removing such an entry drops the label
   * and keeps the movement — the money genuinely moved.
   */
  adoptedMovement: boolean;
  createdBy: string | null;
  createdAt: string;
}

/** How much of the owner's own money is in the shop. */
export interface CapitalPosition {
  contributedFils: number;
  withdrawnFils: number;
  /** Contributions − withdrawals. What the owner has put in, net. */
  netFils: number;
  entryCount: number;
}

/**
 * What an account held before the ledger began: a register float, a bank
 * account that already had money in it, the start of a new set of books.
 *
 * One per account. A second one would double-count, because in a continuous
 * ledger the new period's opening figure is the old period's closing figure,
 * already present as the movements that produced it.
 *
 * Neither account has one today, and none was invented: the register
 * reconciles to the fil from its recorded movements alone.
 */
export interface OpeningBalance {
  id: string;
  account: CashAccount;
  /** The date the account held this amount — the ledger's starting point. */
  effectiveOn: string;
  /** Signed: a bank account can open overdrawn. */
  amountFils: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Something owed and not yet paid: an unpaid purchase or an unpaid expense.
 *
 * One shape for both, because "what do I owe" is one question. `getPayables`
 * used to answer it with purchases alone, so an unpaid bill appeared in no
 * total anywhere — not in Money Out, not in the cash-flow projection, not on
 * the overview tile.
 */
export interface Payable {
  kind: "purchase" | "expense";
  id: string;
  /** What it is, in the owner's words: a supplier name or an expense note. */
  label: string;
  totalFils: number;
  /** The P&L period the cost belongs to. Always known. */
  recognisedOn: string;
  /** When it falls due. Null where nobody recorded one — see `bucketOf`. */
  dueOn: string | null;
  /** How it is expected to be paid, where that is known. */
  method: string | null;
  /**
   * Whether `totalFils` is a settled cost or still a worker's estimate.
   *
   * False for a delivery that has not been approved yet: the price on it is
   * whatever was typed at the door, and for an order placed with no expected
   * price that is zero. A zero adds zero, so such a delivery makes the owed
   * total UNDERSTATED while the list beside it looks complete — the defect is
   * not that the row is there, it is that the figure reads as the whole story.
   *
   * It changes no arithmetic. `getPayables` keeps every unpaid, unvoided
   * purchase exactly as before, and the ageing is computed from the same
   * numbers; this only lets a screen say which of them are not yet priced.
   */
  costConfirmed: boolean;
}

export type PayableBucket = "overdue" | "due_soon" | "later" | "undated";

/** Payables grouped by how late they are, with a total per group. */
export interface PayableAgeing {
  /** The day the ageing is measured against. */
  asOf: string;
  overdue: Payable[];
  dueSoon: Payable[];
  later: Payable[];
  undated: Payable[];
  overdueFils: number;
  dueSoonFils: number;
  laterFils: number;
  undatedFils: number;
  totalFils: number;
}

export type RecurringFrequency =
  | "Monthly"
  | "Weekly"
  | "On invoice"
  | "One-time";

/**
 * A recurring cost's `cost_type` is an expense category: `markRecurringPaid`
 * copies it into `expense_lines.category`. One vocabulary, one constant.
 */
export const RECURRING_TYPES = EXPENSE_CATEGORIES;

export const RECURRING_FREQUENCIES: RecurringFrequency[] = [
  "Monthly",
  "Weekly",
  "On invoice",
  "One-time",
];

export interface RecurringCost {
  id: string;
  name: string;
  costType: string;
  amountFils: number;
  frequency: RecurringFrequency;
  nextDueDate: string;
  defaultMethod: string;
  active: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SettlementChannel = "card" | "benefitpay" | "delivery";
export type SettlementStatus = "pending" | "received";

/**
 * One receipt retiring part or all of one accrued day. The receivable ledger:
 * these rows are what make `settlements.retired_fils` explicable, and what let
 * a receipt be taken back without guessing which days it had covered.
 */
export interface SettlementAllocation {
  id: string;
  settlementPaymentId: string;
  settlementId: string;
  amountFils: number;
  createdBy: string | null;
  createdAt: string;
}

/** An accrued day with money still outstanding on it, and how long for. */
export interface OutstandingDay {
  settlementId: string;
  salesDate: string;
  expectedFils: number;
  retiredFils: number;
  outstandingFils: number;
  /** Days between the sale and the as-at date. The thing worth chasing. */
  ageDays: number;
}

export interface Settlement {
  id: string;
  channel: SettlementChannel;
  platform: string | null;
  periodLabel: string;
  expectedFils: number;
  /**
   * The commission expected to be kept, from the rate in force on the sales
   * date. This is the P&L figure. Confirming a receipt no longer touches it —
   * `confirmSettlementReceived` used to overwrite it, and because
   * `expectedFils` is already net the overwrite was normally 0, so confirming a
   * payout silently erased a closed month's commission and raised its profit.
   */
  accruedFeeFils: number | null;
  /** What the platform actually kept, learned on receipt. Reporting only. */
  receivedFeeFils: number | null;
  /**
   * How much of this day has been retired by receipts: cash received plus any
   * fee the provider kept out of what it owed. `expectedFils - retiredFils` is
   * what is still outstanding on the day.
   *
   * Was `actualFils`, which meant only the cash. The two are different
   * quantities on a channel that accrues gross — a card day can be fully
   * settled with the processor's cut making up the difference — and one column
   * meaning both is the drift that put `fee_fils` and `spent_on` wrong.
   * Maintained only by the allocation functions.
   */
  retiredFils: number;
  receivedOn: string | null;
  status: SettlementStatus;
  note: string | null;
  /**
   * The business date these sales were taken on — the accrual date every dated
   * receivable and commission report filters on. Never null since
   * 20260807_settlement_dates: a settlement with no date is one no report can
   * see.
   */
  salesDate: string;
  /** Pre-fee gross for the day (delivery auto settlements). */
  grossFils: number | null;
  /** The daily closing that created this settlement, if auto. */
  sourceClosingId: string | null;
  /** True when created automatically from an approved EOD. */
  autoCreated: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SettlementPaymentKind = "payout" | "commission";
/** Channels that use the running-total settlement ledger. */
export type LedgerChannel = "card" | "delivery" | "benefitpay";

/**
 * A single owner-recorded settlement entry against a channel's pooled total:
 * a payout received (money in) or a commission kept by the provider.
 */
export interface SettlementPayment {
  id: string;
  channel: LedgerChannel;
  /** Delivery platform; null for card. */
  platform: string | null;
  kind: SettlementPaymentKind;
  amountFils: number;
  /** payout: date the money was received. */
  receivedOn: string | null;
  /** commission: date range the fee applies to. */
  periodFrom: string | null;
  periodTo: string | null;
  /** commission: owner-picked label for the fee. Descriptive only. */
  feeType: string | null;
  /**
   * commission: what kind of charge it is. This, not the channel, decides
   * whether it reduces profit — see `feeReachesPl`. Null on payouts.
   */
  feeKind: FeeKind | null;
  /** The platform statement this charge came on, if the owner recorded one. */
  invoiceId: string | null;
  note: string | null;
  /**
   * The bank's or platform's own reference for this payment, if the owner typed
   * one. ADVISORY: it is how a genuine duplicate is spotted, and it is never
   * unique — see `src/repositories/idempotent.ts` for the mechanism that does
   * refuse a repeated submission.
   */
  reference: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Running-total view for one channel (and platform, for delivery):
 * shouldHave − received − commission = stillOwed.
 */
export interface SettlementLedger {
  channel: LedgerChannel;
  /** Delivery platform; null for card (single ledger). */
  platform: string | null;
  /**
   * BALANCES, as at the end of the period: everything accrued, received and
   * kept up to that date. A receivable is a position, not a flow — "Talabat
   * owes me" is not a figure that can be confined to one month, and showing a
   * month's slice of it under that label is how 5,520.729 BHD came to be read
   * as a current debt.
   */
  /** Everything the channel ever owed, from the sales it took through `asOf`. */
  shouldHaveFils: number;
  /** Cash that arrived, from the recorded payouts. */
  receivedFils: number;
  /** Charges the provider kept, from the recorded commission entries. */
  commissionFils: number;
  /**
   * What is still outstanding: the sum of `expected − retired` over each
   * individual day, not `shouldHave − received − commission`.
   *
   * The pooled subtraction could be right in total while every day read
   * `pending`, and it reduced a delivery day twice by a per-order commission
   * its net accrual already included. Summing the days gives the same answer
   * where the old one was right, a corrected one where it was not, and names
   * the days behind it.
   */
  stillOwedFils: number;
  /**
   * The days with money still on them, oldest first. A receivable you cannot
   * date is one you cannot chase: nine Jahez days have been outstanding since
   * 2026-07-13 and nothing distinguished them from the paid ones.
   */
  outstandingDays: OutstandingDay[];
  /** FLOWS, inside the period only: what accrued, arrived and was kept in it. */
  periodAccruedFils: number;
  periodReceivedFils: number;
  periodCommissionFils: number;
  /** The date the balances are stated as at, YYYY-MM-DD. */
  asOf: string;
  /** Entries dated inside the period. The balances above include earlier ones. */
  payments: SettlementPayment[];
}

/** Projected cash position used by the Cash Flow tab. */
export interface CashFlowProjection {
  availableNowFils: number;
  expectedIncomingFils: number;
  upcomingOutgoingFils: number;
  projectedFils: number;
}

/** Computed metrics for the Money overview. */
export interface MoneySummary {
  /** Net of the cash log across all accounts (money in − money out). */
  cashPositionFils: number;
  /** Net cash in the register. */
  registerBalanceFils: number;
  /** Net money in the bank account. */
  bankBalanceFils: number;
  /** Total money on hand: register + bank ("what I have"). */
  totalMoneyFils: number;
  /**
   * Everything owed and not yet paid: unpaid non-voided purchases AND unpaid
   * expenses. It was purchases alone, so an unpaid bill was in no total here.
   */
  payablesFils: number;
  /** Expenses recorded this calendar month. */
  expensesMonthFils: number;
  /** Inventory purchases recorded this calendar month. */
  inventoryPurchasesMonthFils: number;
  /**
   * The owner's own money in the shop, net of withdrawals — classified
   * entries only. Reads 0 until the owner types the movements that are
   * currently nothing but the words "Owner injection".
   */
  netCapitalFils: number;
}

/** A platform statement as stored. */
export interface PlatformInvoiceRow {
  id: string;
  platformId: string | null;
  channel: LedgerChannel;
  platform: string | null;
  periodFrom: string;
  periodTo: string;
  /** The platform's own invoice number. Advisory, never unique. */
  reference: string | null;
  totalFils: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

/**
 * A statement with what has been recorded against it.
 *
 * `status` and `recordedFils` are derived from the fee entries pointing at the
 * invoice, never stored — a stored status is a second copy of a sum.
 */
export interface PlatformInvoice extends PlatformInvoiceRow {
  recordedFils: number;
  outstandingFils: number;
  status: InvoiceStatus;
  entries: SettlementPayment[];
}
