"use client";

import type { CashAccount } from "@/types/money";
import { formatFils } from "@/lib/calculations/currency";
import {
  accountLabel,
  accountWouldOverdraw,
  projectedBalanceFils,
} from "@/lib/calculations/payment-accounts";
import { AlertTriangle } from "lucide-react";

/**
 * "Register (cash): 55.856 → −43.644 BHD" — what the account holds now and what
 * it will hold once this payment is recorded.
 *
 * On 2026-09-26 a 99.500 BHD bill left a till holding 55.856 and nothing
 * objected. One line of arithmetic, shown before the owner commits, makes that
 * impossible to miss. It lives in one component because five forms move money
 * out of these two accounts and they must all say it the same way.
 */
export function AccountBalanceLine({
  account,
  currentFils,
  /** Signed: negative takes money out of the account, positive puts it in. */
  deltaFils,
  className = "",
}: {
  account: CashAccount;
  currentFils: number;
  deltaFils: number;
  className?: string;
}) {
  const projectedFils = currentFils + deltaFils;

  return (
    <p className={`text-ink-3 text-xs ${className}`}>
      {accountLabel(account)}:{" "}
      <span className="tabular-nums">{formatFils(currentFils)}</span>
      {deltaFils !== 0 && (
        <>
          {" → "}
          <span
            className={`tabular-nums font-semibold ${
              projectedFils < 0 ? "text-rush-red" : ""
            }`}
          >
            {formatFils(projectedFils)}
          </span>
        </>
      )}{" "}
      BHD
    </p>
  );
}

/**
 * The warning shown when a cash payment would take the register below zero.
 * Deliberately names both figures and points at the likely cause, because the
 * overwhelmingly common reason for an overdrawn till is that the money actually
 * came from the bank.
 */
export function OverdrawNotice({
  amountOutFils,
  registerBalanceFils,
  /** What the owner should do instead, if the form offers a choice. */
  remedy = "If this came from the bank, choose the bank instead.",
  className = "",
}: {
  amountOutFils: number;
  registerBalanceFils: number;
  remedy?: string;
  className?: string;
}) {
  if (!accountWouldOverdraw("register", amountOutFils, registerBalanceFils)) {
    return null;
  }

  return (
    <p
      className={`text-rush-red flex items-start gap-1.5 text-xs ${className}`}
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>
        The register only holds{" "}
        <span className="tabular-nums">{formatFils(registerBalanceFils)}</span>{" "}
        BHD. Taking out{" "}
        <span className="tabular-nums">{formatFils(amountOutFils)}</span> BHD in
        cash leaves it at{" "}
        <span className="tabular-nums font-semibold">
          {formatFils(
            projectedBalanceFils(registerBalanceFils, amountOutFils),
          )}
        </span>{" "}
        BHD. {remedy}
      </span>
    </p>
  );
}
