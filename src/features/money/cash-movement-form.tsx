"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatBhd, bhdToFils } from "@/lib/calculations/currency";
import { todayInBahrain } from "@/lib/dates";
import { accountWouldOverdraw } from "@/lib/calculations/payment-accounts";
import {
  AccountBalanceLine,
  OverdrawNotice,
} from "@/features/money/account-balance";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Check } from "lucide-react";

// "Owner injection" and "Owner withdrawal" used to head these two lists, and
// that is all the shop's 517.060 BHD of owner money ever was: a word in a text
// column that nothing could total. They are gone from here because the Cash Log
// now has a typed entry for owner money, and leaving a second route in would
// recreate the problem — two ways to record one thing, one of them with an
// "Affects P&L" checkbox a few lines below that would book the owner's own
// money as revenue.
const IN_REASONS = ["Loan received", "Bank transfer in", "Other income"];
const OUT_REASONS = [
  "Loan payment",
  "Bank transfer out",
  "Other cash movement",
];
const METHODS = ["Cash", "Bank transfer", "Card"];

export function CashMovementForm({
  onDone,
  registerBalanceFils,
  bankBalanceFils,
}: {
  onDone: () => void;
  registerBalanceFils: number;
  bankBalanceFils: number;
}) {
  const router = useRouter();
  // The shop's own date, not the server's UTC date — before 03:00 Bahrain time
  // UTC is still on yesterday.
  const today = todayInBahrain();
  const [direction, setDirection] = useState<"in" | "out">("in");
  const [reason, setReason] = useState(IN_REASONS[0]);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("Cash");
  const [account, setAccount] = useState<"register" | "bank">("register");
  const [occurredOn, setOccurredOn] = useState(today);
  const [affectsPl, setAffectsPl] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOverdraw, setConfirmOverdraw] = useState(false);

  const reasons = direction === "in" ? IN_REASONS : OUT_REASONS;
  const amountFils = bhdToFils(Number(amount) || 0);
  // Signed against the account: "out" takes money away, "in" adds it.
  const deltaFils = direction === "in" ? amountFils : -amountFils;
  const currentFils =
    account === "register" ? registerBalanceFils : bankBalanceFils;
  const overdrawn =
    direction === "out" &&
    accountWouldOverdraw(account, amountFils, registerBalanceFils);

  function switchDirection(d: "in" | "out") {
    setDirection(d);
    setReason((d === "in" ? IN_REASONS : OUT_REASONS)[0]);
  }

  async function handleSave() {
    setError(null);
    if (!(Number(amount) > 0)) {
      setError("Enter an amount greater than 0.");
      return;
    }
    // A till cannot hold less than nothing. Ask once; the owner may still know
    // something the ledger does not.
    if (overdrawn && !confirmOverdraw) {
      setConfirmOverdraw(true);
      return;
    }
    setLoading(true);
    const res = await fetch("/api/money/cash-movements", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        direction,
        reason,
        amountBhd: Number(amount),
        method,
        account,
        occurredOn,
        affectsPl,
      }),
    });
    setLoading(false);

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }

    router.refresh();
    onDone();
  }

  return (
    <div className="max-w-2xl">
      <button
        onClick={onDone}
        className="text-ink-3 hover:text-ink mb-4 inline-flex items-center gap-1.5 text-sm"
      >
        ← Back to Money
      </button>
      <h1 className="text-ink mb-1 text-2xl font-bold">Manual Cash Movement</h1>
      <p className="text-ink-2 mb-5 text-sm">
        Money in/out not tied to a sale or purchase. For money you put in or
        took out yourself, use <strong>My Own Money</strong> on the Cash Log.
      </p>

      <Card>
        <CardContent>
          <div className="mb-4 flex gap-3">
            {(["in", "out"] as const).map((d) => (
              <button
                key={d}
                onClick={() => {
                  switchDirection(d);
                  setConfirmOverdraw(false);
                }}
                className={`flex-1 rounded-xl border px-3 py-3 text-sm font-semibold transition-colors ${
                  direction === d
                    ? "border-navy bg-navy text-white"
                    : "border-line text-ink-2 bg-card"
                }`}
              >
                {d === "in" ? "Money In" : "Money Out"}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="reason">Reason</Label>
              <Select
                id="reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              >
                {reasons.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="amount">Amount (BHD)</Label>
              <Input
                id="amount"
                type="number"
                min="0"
                step="0.001"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setConfirmOverdraw(false);
                }}
                placeholder="0.000"
                className="font-mono"
              />
            </div>
            <div>
              <Label htmlFor="cm-account">Account</Label>
              <Select
                id="cm-account"
                value={account}
                onChange={(e) => {
                  setAccount(e.target.value as "register" | "bank");
                  setConfirmOverdraw(false);
                }}
              >
                <option value="register">Register (cash)</option>
                <option value="bank">Bank account</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="cm-method">Method</Label>
              <Select
                id="cm-method"
                value={method}
                onChange={(e) => setMethod(e.target.value)}
              >
                {METHODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="cm-date">Date</Label>
              <Input
                id="cm-date"
                type="date"
                value={occurredOn}
                onChange={(e) => setOccurredOn(e.target.value)}
              />
            </div>
          </div>

          <label className="bg-bg mt-4 flex cursor-pointer items-center justify-between rounded-xl px-4 py-3">
            <span>
              <span className="text-ink block text-sm font-semibold">
                Affects P&amp;L
              </span>
              <span className="text-ink-3 block text-xs">
                Default is cash flow only
              </span>
            </span>
            <input
              type="checkbox"
              checked={affectsPl}
              onChange={(e) => setAffectsPl(e.target.checked)}
              className="h-5 w-5"
            />
          </label>

          <p className="text-ink-3 mt-3 text-xs">
            Preview:{" "}
            <span
              className={
                direction === "in" ? "text-rush-green" : "text-rush-red"
              }
            >
              {direction === "in" ? "+" : "−"}
              {formatBhd(Number(amount) || 0)} BHD
            </span>
          </p>

          <AccountBalanceLine
            account={account}
            currentFils={currentFils}
            deltaFils={deltaFils}
            className="mt-1"
          />

          <OverdrawNotice
            amountOutFils={direction === "out" ? amountFils : 0}
            registerBalanceFils={registerBalanceFils}
            remedy="If the money moved through the bank, switch the account above."
            className="mt-2"
          />
        </CardContent>
      </Card>

      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-4 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <div className="mt-5 flex gap-3">
        <Button size="lg" onClick={handleSave} disabled={loading}>
          <Check size={18} className="mr-1.5" />
          {loading
            ? "Saving..."
            : overdrawn && confirmOverdraw
              ? "Record anyway"
              : "Record Movement"}
        </Button>
        <Button variant="ghost" size="lg" onClick={onDone} disabled={loading}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
