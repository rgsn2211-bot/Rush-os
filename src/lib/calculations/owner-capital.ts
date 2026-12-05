import type {
  CapitalPosition,
  OwnerCapitalEntry,
} from "@/types/money";

/**
 * The owner's own money in the shop.
 *
 * Contributions and withdrawals are both stored as positive amounts with a
 * kind, so the sign lives in one place. Summing a signed column instead would
 * let a negative contribution exist and mean a withdrawal — two ways to say
 * one thing, which is the divergence this remediation keeps finding.
 */
export function capitalPositionOf(
  entries: OwnerCapitalEntry[],
): CapitalPosition {
  let contributedFils = 0;
  let withdrawnFils = 0;
  for (const e of entries) {
    if (e.kind === "contribution") contributedFils += e.amountFils;
    else withdrawnFils += e.amountFils;
  }
  return {
    contributedFils,
    withdrawnFils,
    netFils: contributedFils - withdrawnFils,
    entryCount: entries.length,
  };
}

/**
 * How much of the money put into the shop is no longer sitting in an account.
 *
 * Every fil in the register or the bank arrived one of three ways: it was
 * already there when the books began, the owner put it in, or trading brought
 * it in. So:
 *
 *     opening + capital in − capital out + trading in − trading out = on hand
 *
 * Rearranged, `opening + net capital − on hand` is exactly the net cash that
 * trading has consumed. That is the figure the owner could not see: the
 * accounts show a loss and a balance, and nothing joined them to the money
 * they put in themselves.
 *
 * It is NOT the loss. Cash also leaves the accounts into stock on the shelves
 * and into sales the delivery apps have not paid for yet, and both come back.
 * The Profit report is where the loss is.
 *
 * The opening balance is part of it for a reason: both accounts have none today
 * (B5-1 seeds nothing), but the moment one is entered, leaving it out would
 * silently overstate this figure by the float.
 */
export function fundingGapFils(input: {
  netCapitalFils: number;
  openingBalanceFils: number;
  totalMoneyFils: number;
}): number {
  return (
    input.openingBalanceFils + input.netCapitalFils - input.totalMoneyFils
  );
}
