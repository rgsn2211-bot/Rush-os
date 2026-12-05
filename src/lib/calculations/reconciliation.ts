import type {
  BankReconciliation,
  CashMovement,
  ReconciliationDrift,
} from "@/types/money";

/**
 * The arithmetic of reconciling one account to one statement date.
 *
 * Three figures, and the whole value of the feature is in keeping them apart:
 *
 *   book    — what the books say the account held
 *   cleared — what the bank has actually confirmed
 *   book − cleared = the items recorded but not yet on a statement
 *
 * The gap between the books and a statement is then two different things with
 * two different answers. Items the bank has not shown yet need nothing done.
 * What the statement shows and the books do not is a missing transaction, and
 * it should be recorded, not written off. Both bank checks in the live data
 * wrote the whole gap off — 174.099 BHD, the entire "other P&L" line on the
 * Profit report — because nothing told them apart.
 */
export function reconciliationOf(input: {
  /** One account's movements. Others are ignored, not an error. */
  movements: CashMovement[];
  account: "register" | "bank";
  asOf: string;
}): {
  bookBalanceFils: number;
  clearedBalanceFils: number;
  cleared: CashMovement[];
  outstanding: CashMovement[];
  outstandingNetFils: number;
} {
  const mine = input.movements.filter((m) => m.account === input.account);

  let bookBalanceFils = 0;
  let clearedBalanceFils = 0;
  let outstandingNetFils = 0;
  const cleared: CashMovement[] = [];
  const outstanding: CashMovement[] = [];

  for (const m of mine) {
    const signed = m.direction === "in" ? m.amountFils : -m.amountFils;
    const inBooks = m.occurredOn <= input.asOf;
    // Cleared ON OR BEFORE the statement date — a movement cleared on a later
    // statement has not been confirmed as at this one.
    const clearedByNow = m.clearedOn !== null && m.clearedOn <= input.asOf;

    if (inBooks) bookBalanceFils += signed;
    if (clearedByNow) {
      clearedBalanceFils += signed;
      cleared.push(m);
    }
    if (inBooks && !clearedByNow) {
      outstanding.push(m);
      outstandingNetFils += signed;
    }
  }

  // `book − cleared === outstandingNet` holds because a movement can only be
  // cleared on a date at or after it occurred, which `complete_bank_
  // reconciliation` enforces when it marks one. A unit test pins the identity.
  const byDate = (a: CashMovement, b: CashMovement) =>
    a.occurredOn === b.occurredOn
      ? a.id.localeCompare(b.id)
      : a.occurredOn.localeCompare(b.occurredOn);
  cleared.sort(byDate);
  outstanding.sort(byDate);

  return {
    bookBalanceFils,
    clearedBalanceFils,
    cleared,
    outstanding,
    outstandingNetFils,
  };
}

/**
 * What the statement shows that nothing in the books explains.
 *
 * Measured against the CLEARED balance, not the book balance. Against the book
 * balance, every payment the bank had not got round to showing would read as
 * unexplained, and the owner would go looking for money that is not missing.
 */
export function unexplainedFils(
  statementBalanceFils: number,
  clearedBalanceFils: number,
): number {
  return statementBalanceFils - clearedBalanceFils;
}

/**
 * Whether a completed sign-off still agrees with the ledger it described.
 *
 * Returns null when it does. A difference means a movement was entered behind
 * it — backdated before its statement date, or un-cleared afterwards — so the
 * conclusion rests on numbers that have since changed.
 */
export function driftOf(
  stored: BankReconciliation,
  fresh: { bookBalanceFils: number; clearedBalanceFils: number },
): ReconciliationDrift | null {
  const bookDeltaFils = fresh.bookBalanceFils - stored.bookBalanceFils;
  const clearedDeltaFils = fresh.clearedBalanceFils - stored.clearedBalanceFils;
  if (bookDeltaFils === 0 && clearedDeltaFils === 0) return null;
  return { bookDeltaFils, clearedDeltaFils };
}
