import type { Payable, PayableAgeing, PayableBucket } from "@/types/money";
import { daysInclusive } from "./fee-apportionment";

/**
 * Accounts payable: what is owed and how late it is.
 *
 * Before this, "payables" meant unpaid purchases only. An unpaid expense was
 * invisible — the Money Out total, the cash-flow projection and the overview
 * tile all left it out — so a bill recognised this month but not yet paid did
 * not appear anywhere as something owed. B2-5 gave expenses a real unpaid state
 * (a NULL `paid_on`, with no cash movement posted); this is what reads it.
 *
 * The arithmetic lives here rather than in the service because it is a business
 * rule about lateness, and in a component it could not be tested.
 */

/** How late a payable is, relative to the day being asked about. */
export function bucketOf(payable: Payable, asOf: string): PayableBucket {
  if (payable.dueOn === null) return "undated";
  if (payable.dueOn < asOf) return "overdue";
  // `daysInclusive` counts both ends, so a bill due today is 1.
  const days = daysInclusive(asOf, payable.dueOn);
  return days <= DUE_SOON_DAYS ? "due_soon" : "later";
}

/**
 * A bill due within a week is "due soon". Chosen to match how the shop pays —
 * the owner settles supplier tabs and bills weekly — so the bucket answers
 * "what must I find money for before next week" rather than being an arbitrary
 * accounting band.
 */
export const DUE_SOON_DAYS = 7;

/**
 * Days past due, or 0 if not yet due. Positive only for `overdue`.
 *
 * An undated payable has no age: the figure would be made up, and a made-up age
 * sorts as though it were known.
 */
export function daysOverdue(payable: Payable, asOf: string): number {
  if (payable.dueOn === null || payable.dueOn >= asOf) return 0;
  return daysInclusive(payable.dueOn, asOf) - 1;
}

/**
 * Group payables and total each bucket.
 *
 * Sorted with the most urgent first inside every bucket: overdue by how late,
 * the rest by when they fall due. An undated payable goes last, because
 * nothing is known about when it is wanted.
 */
export function ageingOf(payables: Payable[], asOf: string): PayableAgeing {
  const buckets: Record<PayableBucket, Payable[]> = {
    overdue: [],
    due_soon: [],
    later: [],
    undated: [],
  };

  for (const p of payables) buckets[bucketOf(p, asOf)].push(p);

  buckets.overdue.sort((a, b) => (a.dueOn ?? "").localeCompare(b.dueOn ?? ""));
  buckets.due_soon.sort((a, b) => (a.dueOn ?? "").localeCompare(b.dueOn ?? ""));
  buckets.later.sort((a, b) => (a.dueOn ?? "").localeCompare(b.dueOn ?? ""));
  buckets.undated.sort((a, b) => a.recognisedOn.localeCompare(b.recognisedOn));

  const total = (rows: Payable[]) =>
    rows.reduce((sum, p) => sum + p.totalFils, 0);

  return {
    asOf,
    overdue: buckets.overdue,
    dueSoon: buckets.due_soon,
    later: buckets.later,
    undated: buckets.undated,
    overdueFils: total(buckets.overdue),
    dueSoonFils: total(buckets.due_soon),
    laterFils: total(buckets.later),
    undatedFils: total(buckets.undated),
    totalFils: total(payables),
  };
}
