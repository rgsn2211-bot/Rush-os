/** Delivery platform domain types. Commission stored as integer basis points. */

export interface DeliveryPlatform {
  id: string;
  name: string;
  /** Commission in basis points: 2500 = 25%. */
  commissionBps: number;
  /** Fixed fee charged per order, in fils. */
  fixedFeeFils: number;
  active: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/** Cost-free shape workers see (no commission/fee). */
export interface DeliveryPlatformLite {
  id: string;
  name: string;
  active: boolean;
  sortOrder: number;
}

/**
 * A commission rate, effective from a date.
 *
 * The rate for a business date is the latest row starting on or before it — the
 * same "latest covering" rule as `platform_rate_on` in the database, so both
 * sides answer the question identically.
 */
export interface DeliveryPlatformRate {
  id: string;
  platformId: string;
  effectiveFrom: string;
  commissionBps: number;
  fixedFeeFils: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export type CommissionRecomputeStatus = "applied" | "reversed";

/** One run of "bring these days' commission into line with the rate history". */
export interface CommissionRecompute {
  id: string;
  platformId: string | null;
  platform: string;
  periodFrom: string;
  periodTo: string;
  status: CommissionRecomputeStatus;
  dayCount: number;
  deltaFils: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  reversedAt: string | null;
}

/** One day a commission recompute would change. */
export interface CommissionRecomputeDay {
  settlementId: string;
  salesDate: string;
  grossFils: number;
  orders: number;
  commissionBps: number;
  fixedFeeFils: number;
  /** What is accrued now. Null where the accrual was never recorded. */
  beforeFils: number | null;
  afterFils: number;
  deltaFils: number;
}

/**
 * What a recompute would do. Nothing is stored: a stored preview goes stale as
 * soon as a day is reconciled or a rate row is added.
 */
export interface CommissionRecomputePreview {
  platformId: string;
  platform: string;
  periodFrom: string;
  periodTo: string;
  days: CommissionRecomputeDay[];
  deltaFils: number;
  /** Commission is an expense, so more commission is less profit. */
  netProfitDeltaFils: number;
  /** Days with no rate on record. The apply refuses while any of these exist. */
  missingRateDates: string[];
  /** Days whose money has already arrived; named rather than silently skipped. */
  reconciledDates: string[];
}
