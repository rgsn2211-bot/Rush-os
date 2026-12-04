/**
 * What the till should hold at the end of a day.
 *
 * The expected figure must come from the recorded ledger, never from the
 * worker's count — otherwise "expected" and "counted" are the same number and
 * the reconciliation can never disagree with itself.
 *
 * The old version read two source tables (register cash-outs and cash
 * purchases) and nothing else, so five kinds of outflow were invisible to it: a
 * cash expense, a deposit to the bank, a manual cash-log entry, a balance
 * adjustment, and any money-in that was not a sale. Reading the ledger for the
 * day catches all of them by construction, including ones added later.
 *
 * The ledger can still lag physical reality in one direction: cash that left
 * the drawer and has not been posted yet — a cash purchase awaiting the owner's
 * approval, or (as the audit found on 2026-09-12) an approved cash-out whose
 * movement was never written. Those are added explicitly, so the figure
 * describes the drawer rather than the books.
 */

export interface DrawerLedgerRow {
  direction: "in" | "out";
  amountFils: number;
  sourceType: string | null;
  sourceId: string | null;
}

/** Cash that physically left the drawer, as its own source record knows it. */
export interface DrawerOutflowSource {
  /** The source row's id, matched against `sourceId` in the ledger. */
  id: string;
  sourceType: string;
  amountFils: number;
}

export interface ExpectedDrawer {
  /** Register cash carried in from before the day. */
  openingFils: number;
  /** The day's cash sales, as the closing records them. */
  cashSalesFils: number;
  /** Other register money-in that day, from the ledger. */
  otherInFils: number;
  /** Register money-out that day, from the ledger. */
  ledgerOutFils: number;
  /** Cash gone from the drawer that the ledger does not show yet. */
  unpostedOutFils: number;
  /** opening + sales + otherIn − ledgerOut − unpostedOut. */
  expectedFils: number;
}

/**
 * @param dayRows      register movements dated on the day
 * @param outflowSources cash known to have left the drawer that day, from the
 *                       source tables (cash purchases, register cash-outs)
 * @param ignoreSourceId a closing's own id, so re-running this after the
 *                       closing has posted its cash sales does not count them
 *                       twice
 */
export function computeExpectedDrawer({
  openingFils,
  cashSalesFils,
  dayRows,
  outflowSources,
  ignoreSourceId,
}: {
  openingFils: number;
  cashSalesFils: number;
  dayRows: DrawerLedgerRow[];
  outflowSources: DrawerOutflowSource[];
  ignoreSourceId?: string | null;
}): ExpectedDrawer {
  // A closing posts its own cash sales into the register on approval. Those
  // sales are already counted via `cashSalesFils`, so its movements are skipped
  // — which makes this safe to recompute at approval and after an edit.
  const rows = ignoreSourceId
    ? dayRows.filter((r) => r.sourceId !== ignoreSourceId)
    : dayRows;

  let otherInFils = 0;
  let ledgerOutFils = 0;
  const posted = new Set<string>();

  for (const r of rows) {
    if (r.direction === "in") otherInFils += r.amountFils;
    else ledgerOutFils += r.amountFils;
    if (r.sourceId) posted.add(`${r.sourceType}:${r.sourceId}`);
  }

  // Only the outflows the ledger has not recorded. Matching on the source id,
  // not on the amount, so two genuine cash purchases of the same value on one
  // day are not mistaken for one posted and one pending.
  const unpostedOutFils = outflowSources
    .filter((s) => !posted.has(`${s.sourceType}:${s.id}`))
    .reduce((sum, s) => sum + s.amountFils, 0);

  return {
    openingFils,
    cashSalesFils,
    otherInFils,
    ledgerOutFils,
    unpostedOutFils,
    expectedFils:
      openingFils +
      cashSalesFils +
      otherInFils -
      ledgerOutFils -
      unpostedOutFils,
  };
}

/**
 * Counted minus expected, or null when nothing was counted.
 *
 * A null count is not a zero count. 33 of 125 days recorded 0, and on 31 of
 * them there were no cash sales at all — counting an empty till is a real
 * answer, and those days produced +1,246.133 BHD of variance that was never a
 * shortage. So a day with no count has no variance, and a genuine zero keeps
 * its own.
 */
export function cashVarianceFils(
  countedFils: number | null,
  expectedFils: number,
): number | null {
  if (countedFils === null) return null;
  return countedFils - expectedFils;
}
