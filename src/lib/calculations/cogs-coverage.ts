/**
 * Does every day of revenue have its cost of sales behind it?
 *
 * The Profit report takes revenue from approved Daily Closings and COGS from
 * `inventory_usage`. Those two come from different acts by different people: a
 * worker closes the day, and someone uploads the POS Sales By Item file that
 * drives the inventory deduction. Either can happen without the other, and
 * when the closing lands alone the day shows **full revenue at zero cost** —
 * profit overstated by the whole day's cost of sales, with nothing on the page
 * to say so.
 *
 * Live example on the audited data: 2026-12-04 has an approved closing of
 * 42,930 fils over 17 orders, one POS import at `status = 'processed'` with
 * `inventory_deducted = false`, and zero usage rows. The flag that says the
 * stock was never deducted has been in the schema all along and nothing read
 * it.
 *
 * Why not the check the roadmap suggested. Comparing `importsCount` against
 * `closingsCount` gives 156 against 157 — it does notice, but only barely, and
 * it cannot say which day, or how much revenue is affected, and it goes quiet
 * the moment two uploads on one day offset a missing one on another (the live
 * data has 158 live imports against 157 closings, so days with two uploads
 * exist). Matching day by day, and checking whether the cost actually landed
 * rather than whether a row exists, answers the question the owner is asking.
 */

export type CoverageProblem =
  /** No POS file was uploaded for this day at all. */
  | "no_import"
  /** A file exists, but its inventory deduction has not been applied. */
  | "import_not_deducted"
  /** The deduction ran, yet no cost landed — unmapped or ignored POS items. */
  | "no_cogs";

export interface CoverageDay {
  date: string;
  netSalesFils: number;
  orders: number;
  problem: CoverageProblem;
}

export interface CogsCoverage {
  /** Approved closings in the period. */
  approvedDays: number;
  /** How many of those have POS cost against them. */
  daysWithCogs: number;
  /** The days with a problem, oldest first. */
  days: CoverageDay[];
  /** Revenue recognised on those days — the amount costed at zero. */
  revenueAtRiskFils: number;
  /**
   * The mirror image: POS cost on a day with no approved closing. Cost without
   * revenue understates profit, and usually means a closing is still waiting in
   * Owner Review rather than that anything is wrong.
   */
  costWithoutRevenue: { date: string; cogsFils: number }[];
}

export interface CoverageInput {
  /** APPROVED closings only — the caller filters. */
  closings: { reportDate: string; netSalesFils: number; totalOrders: number }[];
  /** Live (non-voided) POS imports in the period. */
  imports: { reportDate: string; inventoryDeducted: boolean }[];
  /** Usage rows in the period, any source. */
  usage: { occurredOn: string; sourceType: string; cogsFils: number }[];
}

export function cogsCoverageOf(input: CoverageInput): CogsCoverage {
  // Only POS deductions count as a day's cost of sales. Waste and count
  // variances are dated into the period too, but they are losses, not the cost
  // of what was sold — a day with waste and no import still has no COGS.
  const cogsByDay = new Map<string, number>();
  for (const u of input.usage) {
    if (u.sourceType !== "pos_import") continue;
    cogsByDay.set(u.occurredOn, (cogsByDay.get(u.occurredOn) ?? 0) + u.cogsFils);
  }

  // A day can carry more than one upload (a re-upload, or both branches), so
  // "deducted" is true if ANY of them applied.
  const importedDays = new Set<string>();
  const deductedDays = new Set<string>();
  for (const i of input.imports) {
    importedDays.add(i.reportDate);
    if (i.inventoryDeducted) deductedDays.add(i.reportDate);
  }

  const days: CoverageDay[] = [];
  for (const c of input.closings) {
    const hasCogs = cogsByDay.has(c.reportDate);
    if (hasCogs) continue;

    // Ordered by what the owner has to do about it: upload the file, apply the
    // deduction, or map the POS items.
    const problem: CoverageProblem = !importedDays.has(c.reportDate)
      ? "no_import"
      : !deductedDays.has(c.reportDate)
        ? "import_not_deducted"
        : "no_cogs";

    days.push({
      date: c.reportDate,
      netSalesFils: c.netSalesFils,
      orders: c.totalOrders,
      problem,
    });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));

  const closedDays = new Set(input.closings.map((c) => c.reportDate));
  const costWithoutRevenue = [...cogsByDay.entries()]
    .filter(([date]) => !closedDays.has(date))
    .map(([date, cogsFils]) => ({ date, cogsFils }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    approvedDays: input.closings.length,
    daysWithCogs: input.closings.filter((c) => cogsByDay.has(c.reportDate))
      .length,
    days,
    revenueAtRiskFils: days.reduce((s, d) => s + d.netSalesFils, 0),
    costWithoutRevenue,
  };
}

/** What the owner should do about each problem, in their own words. */
export function remedyFor(problem: CoverageProblem): string {
  switch (problem) {
    case "no_import":
      return "No Sales By Item file for this day — upload it so the ingredients come out of stock.";
    case "import_not_deducted":
      return "The file is here but stock was never deducted — open the import and apply it.";
    case "no_cogs":
      return "The deduction ran but matched nothing — check the POS item mapping for this day.";
  }
}
