import type { CashAccount } from "@/types/money";

/**
 * Which money account a payment method draws from — the single source of truth,
 * shared by the server (posting the cash movement) and the forms (telling the
 * owner which account they are about to debit).
 *
 * It lives here rather than in a service because the forms need it too, and two
 * copies that drift apart would show the owner one account while debiting
 * another. That is precisely the failure this module exists to prevent: on
 * 2026-09-26 a 99.500 BHD electricity bill was saved with the expense form's
 * default method "Cash" and so came out of the till instead of the bank, taking
 * the register negative for the first time. The routing was right; nothing in
 * the form ever said where the money would come from.
 *
 * Anything that is not cash settles through the bank, so an unrecognised or
 * missing method routes to `bank` — never to the till.
 */
export function methodToAccount(method: string | null | undefined): CashAccount {
  return method === "Cash" ? "register" : "bank";
}

/** How an account is named to the owner. */
export function accountLabel(account: CashAccount): string {
  return account === "register" ? "Register (cash)" : "Bank account";
}

/**
 * A payment method labelled with the account it draws from, e.g.
 * "Cash — from register". The account is the part that matters, so it is never
 * left implicit.
 */
export function methodOptionLabel(method: string): string {
  return `${method} — from ${methodToAccount(method) === "register" ? "register" : "bank"}`;
}

/** The balance an account would hold after `amountFils` is paid out of it. */
export function projectedBalanceFils(
  currentFils: number,
  amountFils: number,
): number {
  return currentFils - amountFils;
}

/**
 * True when taking `amountOutFils` out of `account` would overdraw the register.
 *
 * Only the register is flagged: a till cannot hold less than no cash, so a
 * negative register means the payment did not really come from it. A bank
 * account genuinely can be overdrawn, which is a real position rather than a
 * data-entry error, so it is not treated as a warning.
 */
export function accountWouldOverdraw(
  account: CashAccount,
  amountOutFils: number,
  registerBalanceFils: number,
): boolean {
  if (account !== "register") return false;
  if (amountOutFils <= 0) return false;
  return projectedBalanceFils(registerBalanceFils, amountOutFils) < 0;
}

/** The same check, for the forms that pick a payment method rather than an account. */
export function wouldOverdrawRegister(
  method: string | null | undefined,
  amountFils: number,
  registerBalanceFils: number,
): boolean {
  return accountWouldOverdraw(
    methodToAccount(method),
    amountFils,
    registerBalanceFils,
  );
}
