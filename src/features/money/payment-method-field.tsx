"use client";

import { PAYMENT_METHODS } from "@/types/money";
import {
  methodToAccount,
  methodOptionLabel,
} from "@/lib/calculations/payment-accounts";
import {
  AccountBalanceLine,
  OverdrawNotice,
} from "@/features/money/account-balance";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";

/** The sentinel for "nothing chosen yet". Never a real method. */
export const NO_METHOD = "";

interface Props {
  /** The chosen method, or NO_METHOD while the owner has not picked one. */
  method: string;
  onChange: (method: string) => void;
  /** Amount being paid, in fils, for the projected balance. */
  amountFils: number;
  registerBalanceFils: number;
  bankBalanceFils: number;
  id?: string;
}

/**
 * Payment-method picker that says which account the money leaves and what that
 * account will hold afterwards.
 *
 * Three deliberate choices, each one answering a way the old field failed:
 *
 * - **No default.** It used to open on "Cash". 39 of 40 recorded expenses were
 *   bank transfers, so the default was wrong almost every time, and on
 *   2026-09-26 a 99.500 BHD electricity bill was saved with it untouched and
 *   came out of the till.
 * - **The account is named in every option.** The old dropdown showed only
 *   "Cash" / "Bank transfer" and nothing anywhere said which account that
 *   debited.
 * - **The projected balance is shown.** 99.500 BHD left a till holding 55.856,
 *   and nothing objected. "Register 55.856 → −43.644" makes that impossible to
 *   miss.
 */
export function PaymentMethodField({
  method,
  onChange,
  amountFils,
  registerBalanceFils,
  bankBalanceFils,
  id = "method",
}: Props) {
  const chosen = method !== NO_METHOD;
  const account = methodToAccount(method);
  const currentFils =
    account === "register" ? registerBalanceFils : bankBalanceFils;

  return (
    <div>
      <Label htmlFor={id}>Payment method</Label>
      <Select
        id={id}
        value={method}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!chosen}
      >
        <option value={NO_METHOD}>Select a payment method…</option>
        {PAYMENT_METHODS.map((m) => (
          <option key={m} value={m}>
            {methodOptionLabel(m)}
          </option>
        ))}
      </Select>

      {chosen && (
        <AccountBalanceLine
          account={account}
          currentFils={currentFils}
          deltaFils={-amountFils}
          className="mt-1.5"
        />
      )}

      <OverdrawNotice
        amountOutFils={account === "register" ? amountFils : 0}
        registerBalanceFils={registerBalanceFils}
        remedy="If this was paid from the bank, choose Bank transfer instead."
        className="mt-1.5"
      />
    </div>
  );
}
