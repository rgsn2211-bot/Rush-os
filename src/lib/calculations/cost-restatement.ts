/**
 * Retroactive fixed-cost restatement — the arithmetic (B3-2).
 *
 * `effectiveUnitCostFils` is evaluated when stock is consumed and frozen into
 * `inventory_usage.cogs_fils`, so changing an item's costing method fixes only
 * the future. These are the rules for re-costing the past, reversibly.
 *
 * The one invariant everything else serves: **the restated cost carries the
 * whole effect**. The variance between the original basis and the restated one
 * is a reconciliation figure for the owner to read, never a second deduction
 * (requirement 7). `costingVarianceFils` and `effectiveCogsFils` below are the
 * two halves of that promise, and `profit.test.ts` asserts
 * `netProfit(restated) − netProfit(original) === costingVariance` exactly.
 */

/** The side of a usage row this module needs. */
export interface RestatableRow {
  /** Signed: positive = consumed, negative = restored (a count overage). */
  qtyBase: number;
  /** What it cost when it happened, as frozen at consumption time. */
  cogsFils: number;
  /** What it cost when it happened, preserved by the first restatement. */
  originalCogsFils: number | null;
  /** What it costs now, or null when nothing restates it. */
  restatedCogsFils: number | null;
}

/**
 * What a quantity costs at a flat rate, in whole fils.
 *
 * Signed on purpose: a count overage has a negative `qtyBase` and was costed
 * negative in the first place, so restating it must stay negative or the
 * Losses report would turn stock found into stock lost.
 */
export function restatedCogsFils(qtyBase: number, rateFils: number): number {
  if (rateFils < 0) throw new Error("rateFils cannot be negative");
  return Math.round(qtyBase * rateFils);
}

/**
 * The cost a report must use: the restated figure when there is one, otherwise
 * what it cost at the time.
 *
 * Every read path goes through this. A report that reached for `cogsFils`
 * directly would show the uncorrected number while the rest of the page showed
 * the corrected one, and the two would differ by exactly the variance — which
 * is the double-counting this guards against.
 */
export function effectiveCogsFils(row: {
  cogsFils: number;
  restatedCogsFils: number | null;
}): number {
  return row.restatedCogsFils ?? row.cogsFils;
}

/** What the rows cost on the basis they were originally recorded on. */
export function originalBasisFils(rows: RestatableRow[]): number {
  return rows.reduce((sum, r) => sum + (r.originalCogsFils ?? r.cogsFils), 0);
}

/** What they cost now. */
export function effectiveBasisFils(rows: RestatableRow[]): number {
  return rows.reduce((sum, r) => sum + effectiveCogsFils(r), 0);
}

/**
 * How much the restatements changed the cost of these rows.
 *
 * Positive = the corrected basis costs LESS, so profit is that much better.
 * Display only. Subtracting it from profit would deduct the correction twice,
 * because the restated cost in `effectiveCogsFils` already carries it.
 */
export function costingVarianceFils(rows: RestatableRow[]): number {
  return originalBasisFils(rows) - effectiveBasisFils(rows);
}

export interface RestatementPeriod {
  periodFrom: string;
  periodTo: string;
}

/** Whether two inclusive date ranges share any day. */
export function periodsOverlap(
  a: RestatementPeriod,
  b: RestatementPeriod,
): boolean {
  return a.periodFrom <= b.periodTo && b.periodFrom <= a.periodTo;
}

/** The days two ranges share, or null when they share none. */
export function overlapOf(
  a: RestatementPeriod,
  b: RestatementPeriod,
): RestatementPeriod | null {
  if (!periodsOverlap(a, b)) return null;
  return {
    periodFrom: a.periodFrom > b.periodFrom ? a.periodFrom : b.periodFrom,
    periodTo: a.periodTo < b.periodTo ? a.periodTo : b.periodTo,
  };
}

/**
 * The first day after an existing restatement, for the "narrow the new period"
 * option — so the owner can keep both corrections instead of superseding one.
 *
 * Returns null when narrowing would leave nothing: the existing restatement
 * already covers the whole of the new period, and the only choices are to
 * supersede it or to stop.
 */
export function narrowedStart(
  candidate: RestatementPeriod,
  existing: RestatementPeriod,
): string | null {
  if (existing.periodTo >= candidate.periodTo) return null;
  if (existing.periodTo < candidate.periodFrom) return candidate.periodFrom;
  return addDay(existing.periodTo);
}

function addDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Which applied restatements a proposed one would collide with.
 *
 * Overlap is surfaced, never silently merged: the later restatement wins over
 * the shared days only once the owner has said so. The two 24.565 BHD card
 * payouts the audit cleared are the same lesson in another ledger — the system
 * must not decide, on a resemblance, that two records are really one.
 */
export function findOverlaps<T extends RestatementPeriod>(
  candidate: RestatementPeriod,
  applied: T[],
): { restatement: T; overlap: RestatementPeriod }[] {
  const out: { restatement: T; overlap: RestatementPeriod }[] = [];
  for (const r of applied) {
    const overlap = overlapOf(candidate, r);
    if (overlap) out.push({ restatement: r, overlap });
  }
  return out;
}
