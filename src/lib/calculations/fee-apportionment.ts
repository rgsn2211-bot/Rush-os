import { addDays, type Period } from "@/lib/dates";

/**
 * Spreading a dated amount across reporting periods.
 *
 * A platform invoice covers a date range — Talabat bills 25 Oct – 5 Nov, a card
 * processor bills a statement month, a subscription covers a calendar month.
 * The report asking for October has to decide how much of that invoice is
 * October's.
 *
 * Before this module the answer was "all of it, in whichever month the END date
 * falls in" (`listCommissionEntriesBetween` filtered on `period_to` alone). A
 * 12-day fee straddling the month end landed 100% in November and 0% in
 * October, and a fee with no dates at all landed nowhere — invisible to the P&L
 * in every period.
 *
 * Here it is apportioned by day: 7 of those 12 days are October's, so October
 * carries 7/12 of the fee.
 */

/** A dated range. Both ends INCLUSIVE — this is how an invoice reads. */
export interface DateWindow {
  from: string;
  to: string;
}

/** Whole days in [from, to], counting both ends. A single day is 1, not 0. */
export function daysInclusive(from: string, to: string): number {
  const ms =
    new Date(`${to}T00:00:00Z`).getTime() -
    new Date(`${from}T00:00:00Z`).getTime();
  return Math.floor(ms / 86_400_000) + 1;
}

/**
 * How much of `amountFils` has accrued by the end of `throughDate`.
 *
 * Every apportioned share is a DIFFERENCE of two of these, which is what makes
 * the shares exact. Rounding each period's slice on its own would let twelve
 * monthly slices of a yearly fee sum to a fil more or less than the fee;
 * rounding the running total instead means consecutive periods telescope —
 * (c2 − c1) + (c3 − c2) = c3 − c1 — so a partition of the window always sums to
 * the whole amount with no remainder to chase. That is requirement 7 from the
 * other direction: a fee must not be counted twice, and must not evaporate at a
 * period edge either.
 */
function accruedThrough(
  amountFils: number,
  window: DateWindow,
  throughDate: string,
): number {
  const total = daysInclusive(window.from, window.to);
  if (total <= 0) return 0;
  if (throughDate < window.from) return 0;
  if (throughDate >= window.to) return amountFils;
  const elapsed = daysInclusive(window.from, throughDate);
  return Math.round((amountFils * elapsed) / total);
}

/**
 * The part of `amountFils` that belongs to `period`.
 *
 * Zero when the window misses the period entirely; the whole amount when the
 * period contains the window; a day-weighted slice when they overlap.
 */
export function apportionToPeriod(
  amountFils: number,
  window: DateWindow,
  period: Period,
): number {
  if (window.to < window.from) return 0;
  return (
    accruedThrough(amountFils, window, period.toInclusive) -
    accruedThrough(amountFils, window, addDays(period.fromInclusive, -1))
  );
}

/** Does this window touch the period at all? */
export function windowOverlapsPeriod(
  window: DateWindow,
  period: Period,
): boolean {
  return window.from <= period.toInclusive && window.to >= period.fromInclusive;
}

/**
 * The window a recorded settlement payment belongs to.
 *
 * A payout is a single day: the money arrived or it did not. A commission is an
 * invoice period. The fallbacks exist for rows recorded before either was
 * required — a dateless row anchored to nothing is a row no report can see, so
 * it anchors to the day it was recorded rather than disappearing.
 */
export function paymentWindow(payment: {
  kind: "payout" | "commission";
  receivedOn: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  createdAt: string;
}): DateWindow {
  const recorded = payment.createdAt.slice(0, 10);
  if (payment.kind === "payout") {
    const day = payment.receivedOn ?? recorded;
    return { from: day, to: day };
  }
  const from = payment.periodFrom ?? payment.periodTo ?? recorded;
  const to = payment.periodTo ?? payment.periodFrom ?? recorded;
  return from <= to ? { from, to } : { from: to, to: from };
}
