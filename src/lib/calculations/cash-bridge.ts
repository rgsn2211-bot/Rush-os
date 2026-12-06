/**
 * Why profit and the bank disagree.
 *
 * This is the question the whole audit turned on. The Profit report said one
 * thing and the Money page said another, and both were right: profit counts a
 * card sale the day it happens, the bank sees it a fortnight later; profit
 * charges an ingredient when it is used, the bank paid for it when the crate
 * arrived; profit knows nothing about the owner putting money in. Without a
 * statement that joins them, the owner is left choosing which number to
 * believe.
 *
 * Shape of a November on the live data: 1,002,050 fils of revenue of which
 * only 39,500 was cash in the till, 865,000 fils of expenses PAID against
 * 600,000 recognised (arrears), and 484,630 fils of stock received against
 * 289,955 paid for. Every one of those gaps is a line here.
 *
 * ## It closes by construction, and that is the point
 *
 * Each line is `what cash did − what profit said` for one category, and the
 * categories partition both sides. So:
 *
 * ```
 *   netProfit = R − C − E − F − L + O
 *   Δcash     = S + K + X + Cap + Oth
 *
 *   sales      = S − (R − F)
 *   stock      = K + C + L
 *   expenses   = X + E
 *   capital    = Cap
 *   other      = Oth − O
 *
 *   netProfit + Σlines  =  S + K + X + Cap + Oth  =  Δcash
 * ```
 *
 * The residual is therefore zero whenever the cash partition is exhaustive —
 * which makes a non-zero residual a real finding rather than rounding: it means
 * a cash movement carries a `source_type` this bridge does not know, so money
 * moved for a reason nothing on the P&L explains. It is reported, never
 * absorbed. (The 2026-06-30 register→bank deposit pair is untagged, so it lands
 * in `other` rather than netting to nothing as a tagged transfer would.)
 */

/** Cash movements grouped by what posted them. */
export interface CashBySource {
  sourceType: string | null;
  /** Signed: money in is positive, money out negative. */
  netFils: number;
}

export interface BridgeLine {
  key: "sales" | "stock" | "expenses" | "capital" | "other";
  label: string;
  /** Signed, in the direction it pushes cash relative to profit. */
  fils: number;
  note: string;
}

export interface CashBridge {
  netProfitFils: number;
  lines: BridgeLine[];
  /** netProfit + Σ lines. */
  explainedChangeFils: number;
  /** What the ledger actually did over the period. */
  actualChangeFils: number;
  /** actual − explained. Zero unless a source type is unaccounted for. */
  residualFils: number;
  openingCashFils: number;
  closingCashFils: number;
  /** Source types that fell through to `other` — named so they can be chased. */
  unmappedSources: string[];
}

/** Cash that is a customer paying us. */
const SALES_SOURCES = new Set(["daily_closing", "settlement_payout"]);
/** Cash that is us paying for stock. */
const STOCK_SOURCES = new Set(["purchase_payment"]);
/** Cash that is us paying a bill. */
const EXPENSE_SOURCES = new Set(["expense"]);
/** Cash that is the owner's own money moving in or out. */
const CAPITAL_SOURCES = new Set(["owner_capital"]);

/**
 * Source types that are genuinely "other" rather than a gap in the mapping:
 * they move cash for reasons the P&L either covers under Other P&L movements or
 * does not touch at all. Listed explicitly so a NEW source type that nobody
 * mapped shows up in `unmappedSources` instead of hiding here.
 */
const KNOWN_OTHER_SOURCES = new Set([
  "balance_adjustment",
  "cash_transfer",
  "opening_balance",
  "register_cash_out",
  "settlement",
  "settlement_reconcile",
]);

export interface BridgeInput {
  /** From the Profit report, for the same period. */
  profit: {
    netProfitFils: number;
    /** Revenue recognised from approved closings. */
    revenueFils: number;
    /** Cost of goods sold. */
    cogsFils: number;
    /** Waste and count shrinkage. */
    lossesFils: number;
    /** Expenses recognised in the period. */
    expensesFils: number;
    /** Commission and platform fees charged against revenue. */
    feesFils: number;
    /** Net of the movements flagged as affecting P&L. */
    otherPlFils: number;
  };
  /** Every cash movement in the period, netted by source type. */
  cash: CashBySource[];
  openingCashFils: number;
  closingCashFils: number;
}

export function cashBridgeOf(input: BridgeInput): CashBridge {
  const { profit } = input;

  let salesCash = 0;
  let stockCash = 0;
  let expenseCash = 0;
  let capitalCash = 0;
  let otherCash = 0;
  const unmappedSources: string[] = [];

  for (const row of input.cash) {
    const key = row.sourceType;
    if (key !== null && SALES_SOURCES.has(key)) salesCash += row.netFils;
    else if (key !== null && STOCK_SOURCES.has(key)) stockCash += row.netFils;
    else if (key !== null && EXPENSE_SOURCES.has(key))
      expenseCash += row.netFils;
    else if (key !== null && CAPITAL_SOURCES.has(key))
      capitalCash += row.netFils;
    else {
      otherCash += row.netFils;
      // An untagged movement is expected (anything predating B2-3's tagging);
      // an unrecognised TAG is not, and is worth naming.
      if (key !== null && !KNOWN_OTHER_SOURCES.has(key)) {
        if (!unmappedSources.includes(key)) unmappedSources.push(key);
      }
    }
  }

  const salesLine = salesCash - (profit.revenueFils - profit.feesFils);
  const stockLine = stockCash + profit.cogsFils + profit.lossesFils;
  const expenseLine = expenseCash + profit.expensesFils;
  const capitalLine = capitalCash;
  const otherLine = otherCash - profit.otherPlFils;

  const lines: BridgeLine[] = [
    {
      key: "sales",
      label: "Sales counted but not yet in the bank",
      fils: salesLine,
      note: "Card, BenefitPay and delivery sales count on the day they happen. The money arrives when the platform pays out — and some of it has not.",
    },
    {
      key: "stock",
      label: "Stock paid for vs stock used up",
      fils: stockLine,
      note: "Profit is charged for ingredients when they are sold, wasted or found missing. Cash left when the stock was paid for, which is a different day and a different amount.",
    },
    {
      key: "expenses",
      label: "Bills charged vs bills paid",
      fils: expenseLine,
      note: "An expense hits profit in the period it belongs to. Cash leaves when it is actually paid, which for arrears can be weeks later.",
    },
    {
      key: "capital",
      label: "Your own money in and out",
      fils: capitalLine,
      note: "Money you put in or took out is not profit or loss — but it is the difference between a till that is empty and one that is not.",
    },
    {
      key: "other",
      label: "Other money movements",
      fils: otherLine,
      note: "Balance corrections, register-to-bank deposits and anything else that moved money without being a sale, a bill or stock.",
    },
  ];

  const explainedChangeFils =
    profit.netProfitFils + lines.reduce((s, l) => s + l.fils, 0);
  const actualChangeFils = input.closingCashFils - input.openingCashFils;

  return {
    netProfitFils: profit.netProfitFils,
    lines,
    explainedChangeFils,
    actualChangeFils,
    residualFils: actualChangeFils - explainedChangeFils,
    openingCashFils: input.openingCashFils,
    closingCashFils: input.closingCashFils,
    unmappedSources,
  };
}
