import type { FeeKind } from "@/lib/calculations/settlement-fees";
/**
 * Shapes for the owner Profit / COGS / Losses reports. All money is integer
 * fils; every report covers one period [fromInclusive, toExclusive).
 */

export interface RevenueMethodLine {
  key: "cash" | "card" | "benefitpay" | "delivery";
  label: string;
  salesFils: number;
  orders: number;
}

export interface RevenuePlatformLine {
  platformId: string;
  name: string;
  salesFils: number;
  orders: number;
}

import type { CogsCoverage } from "@/lib/calculations/cogs-coverage";

export interface RevenueReport {
  netSalesFils: number;
  /**
   * Σ of the discount the worker records on each closing. Shown to the owner,
   * never part of the profit rollup — and deliberately NOT subtracted from
   * revenue, because it never was in it.
   *
   * `computeClosingFigures` builds `netSalesFils` from the four TENDERED
   * amounts (cash + card + BenefitPay + delivery), which are what the shop was
   * actually paid. A discount is the gap between the menu price and that, so it
   * is already reflected by its absence. Subtracting it would remove money
   * twice; adding it would invent revenue the shop never took. The figure is
   * disclosure: how much was given away at the till (681.291 BHD over the
   * audited period), which is a pricing question, not a P&L line.
   */
  discountFils: number;
  totalOrders: number;
  methods: RevenueMethodLine[];
  deliveryPlatforms: RevenuePlatformLine[];
  /**
   * Σ (counted − expected) over the days that were actually counted. Shown to
   * the owner, never part of the profit rollup: whether a shortage is a loss is
   * a decision made through a reconciliation.
   */
  cashVarianceFils: number;
  /** How many of those closings had the drawer counted at all. */
  countedClosingsCount: number;
  /** Approved closings found in the period vs calendar days in the period. */
  closingsCount: number;
  daysInPeriod: number;
}

export interface CogsProductLine {
  productId: string;
  name: string;
  groupName: string;
  unitsSold: number;
  salesFils: number;
  cogsFils: number;
}

export interface CogsGroupLine {
  /** Group name snapshotted at deduction time ("Ungrouped" when none). */
  name: string;
  cogsFils: number;
}

export interface CogsItemLine {
  inventoryItemId: string;
  name: string;
  baseUnit: string;
  qtyBase: number;
  cogsFils: number;
}

export interface CogsReport {
  /** Total POS-deduction COGS for the period. */
  totalFils: number;
  byProduct: CogsProductLine[];
  byGroup: CogsGroupLine[];
  byItem: CogsItemLine[];
  /** Ledger rows from before per-product tracking (item-level backfill). */
  unattributedFils: number;
  /**
   * "Of which complimentary": recipe cost of approved complimentary items in
   * the period. A subset of totalFils — never subtracted a second time.
   */
  complimentaryCostFils: number;
  /** Menu value of those complimentary items (revenue given away). */
  complimentaryValueFils: number;
  complimentaryCount: number;
  /** Imports that fed this period (deducted, non-voided). */
  importsCount: number;
}

export interface LossReport {
  wasteFils: number;
  /** Net count variance cost: positive = shrinkage loss, negative = overage. */
  countShrinkFils: number;
  totalFils: number;
}

export interface ExpenseCategoryLine {
  category: string;
  amountFils: number;
}

export interface FeeReport {
  /** Delivery commission accrued per day from the dated platform rates. */
  deliveryCommissionFils: number;
  /**
   * Recorded fee entries that reduce profit, apportioned to this period.
   * Everything except a per-order commission on a delivery platform, where the
   * accrual above already carries the same money.
   */
  recordedFeesFils: number;
  /** The same figure grouped by kind, so the owner can see what they were. */
  recordedFeesByKind: { kind: FeeKind; amountFils: number }[];
  /**
   * Accrued per-order commission per delivery platform, and the recorded fee
   * entries that reach the P&L with the channel and platform they name. Both
   * sum back to the totals above; they exist so a per-channel view can use the
   * SAME fees the P&L deducted rather than deciding again which ones count.
   */
  accruedByPlatform: { platform: string; feeFils: number }[];
  recordedFeeShares: {
    channel: string;
    platform: string | null;
    feeFils: number;
  }[];
  /**
   * Recorded fees deliberately NOT deducted, because the accrual has them.
   * Shown so adding the platform's statement up by hand reconciles, instead of
   * looking like a charge was missed.
   */
  reconcilingOnlyFils: number;
  totalFils: number;
}

export interface OtherPlReport {
  inFils: number;
  outFils: number;
  /** in − out; positive is a gain (e.g. positive balance adjustment). */
  netFils: number;
}

export interface ProfitSummary {
  netSalesFils: number;
  cogsFils: number;
  grossProfitFils: number;
  expensesFils: number;
  feesFils: number;
  lossesFils: number;
  otherPlNetFils: number;
  netProfitFils: number;
  /**
   * What the applied cost restatements changed, positive = profit improved.
   *
   * **Display only.** The restated cost is already inside `cogsFils` and
   * `lossesFils`, so this is a reconciliation line back to the original basis,
   * never a further deduction (requirement 7).
   */
  costingVarianceFils: number;
  /** Net profit on the basis the consumption was originally recorded on. */
  netProfitOnOriginalBasisFils: number;
}

/**
 * How much of this period's cost has been retroactively restated, and what the
 * same period cost before it was.
 */
export interface CostingBasisReport {
  /** Positive = the corrected basis costs less, so profit improved by this. */
  varianceFils: number;
  restatedRowCount: number;
  restatedItemCount: number;
  originalCogsFils: number;
  originalLossesFils: number;
}

export interface ProfitReport {
  fromInclusive: string;
  /** Human-facing last day of the period (inclusive). */
  toInclusive: string;
  revenue: RevenueReport;
  /**
   * Whether each day of revenue has its cost of sales behind it. Empty
   * `days` means it does; anything in there means profit is overstated for
   * those days by their whole cost of sales.
   */
  coverage: CogsCoverage;
  cogs: CogsReport;
  losses: LossReport;
  costing: CostingBasisReport;
  expensesTotalFils: number;
  expensesByCategory: ExpenseCategoryLine[];
  fees: FeeReport;
  otherPl: OtherPlReport;
  summary: ProfitSummary;
}
