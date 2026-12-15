"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { PayableAgeing, Payable, PayableBucket } from "@/types/money";
import { formatFils } from "@/lib/calculations/currency";
import { daysOverdue, DUE_SOON_DAYS } from "@/lib/calculations/payables";
import {
  methodToAccount,
  accountLabel,
  accountWouldOverdraw,
} from "@/lib/calculations/payment-accounts";
import { todayInBahrain } from "@/lib/dates";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/ui/empty-state";
import { AccountBalanceLine, OverdrawNotice } from "@/features/money/account-balance";

/**
 * Accounts payable: unpaid purchases AND unpaid expenses, grouped by how late.
 *
 * The Payables tab used to list unpaid purchases only, reusing the purchase
 * table. An unpaid expense appeared nowhere — so a bill recognised this month
 * but not yet settled was in no total on any screen, and 415.000 BHD of unpaid
 * purchases looked like the whole of what the shop owed.
 *
 * Grouped rather than sorted into one list, because the groups are what the
 * owner acts on: overdue is a problem, due within a week is this week's cash
 * requirement, and the rest is information.
 */
export function PayablesView({
  ageing,
  registerBalanceFils,
  bankBalanceFils,
  methods,
}: {
  ageing: PayableAgeing;
  registerBalanceFils: number;
  bankBalanceFils: number;
  methods: string[];
}) {
  const [paying, setPaying] = useState<Payable | null>(null);

  if (paying) {
    return (
      <PayForm
        payable={paying}
        registerBalanceFils={registerBalanceFils}
        bankBalanceFils={bankBalanceFils}
        methods={methods}
        onDone={() => setPaying(null)}
      />
    );
  }

  if (ageing.totalFils === 0 && ageing.undated.length === 0) {
    return <EmptyState message="No outstanding payables — everything is paid." />;
  }

  const groups: { bucket: PayableBucket; label: string; rows: Payable[]; totalFils: number; tone: string }[] = [
    {
      bucket: "overdue",
      label: "Overdue",
      rows: ageing.overdue,
      totalFils: ageing.overdueFils,
      tone: "text-rush-red",
    },
    {
      bucket: "due_soon",
      label: `Due within ${DUE_SOON_DAYS} days`,
      rows: ageing.dueSoon,
      totalFils: ageing.dueSoonFils,
      tone: "text-rush-amber",
    },
    {
      bucket: "later",
      label: "Due later",
      rows: ageing.later,
      totalFils: ageing.laterFils,
      tone: "text-ink-2",
    },
    {
      bucket: "undated",
      label: "No due date recorded",
      rows: ageing.undated,
      totalFils: ageing.undatedFils,
      tone: "text-ink-3",
    },
  ];

  /*
   * Deliveries still waiting for the owner's cost check.
   *
   * Their price is whatever was typed at the door, and an order placed with no
   * expected price carries zero — which adds zero to the total while the row
   * sits in the list looking complete. Counting them here is the whole point:
   * the figure stays exactly as it was, and stops being read as the whole
   * story.
   */
  const unpriced = [
    ...ageing.overdue,
    ...ageing.dueSoon,
    ...ageing.later,
    ...ageing.undated,
  ].filter((p) => !p.costConfirmed);

  return (
    <div>
      {unpriced.length > 0 && (
        <Card className="mb-4 border-amber-300 bg-amber-50/60 p-4">
          <div className="text-ink text-sm font-semibold">
            {unpriced.length === 1
              ? "1 delivery here is not yet priced"
              : `${unpriced.length} deliveries here are not yet priced`}
          </div>
          <p className="text-ink-2 mt-1 text-xs leading-relaxed">
            The amount shown is what was entered at the door, which for an order
            placed without an expected price is nothing at all. What you owe is
            therefore at least these totals and possibly more — approve each
            delivery to settle its cost.
          </p>
        </Card>
      )}

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {groups.map((g) => (
          <Card key={g.bucket} className="p-4">
            <div className="text-ink-3 text-xs font-semibold">{g.label}</div>
            <div className={`font-mono text-[17px] font-bold ${g.tone}`}>
              {formatFils(g.totalFils)}
            </div>
            <div className="text-ink-3 text-xs">
              {g.rows.length} item{g.rows.length === 1 ? "" : "s"}
            </div>
          </Card>
        ))}
      </div>

      <p className="text-ink-3 mb-4 text-sm">
        Everything owed and not yet paid — inventory purchases and expenses
        together. Measured against {ageing.asOf}. An expense with no payment
        date has had no money taken from any account.
      </p>

      {groups
        .filter((g) => g.rows.length > 0)
        .map((g) => (
          <div key={g.bucket} className="mb-5">
            <div className="text-ink-3 mb-2 text-xs font-semibold uppercase">
              {g.label} · {formatFils(g.totalFils)} BHD
            </div>
            <Card className="overflow-x-auto p-0">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-line-2 text-ink-3 border-b text-left text-xs">
                    <th className="px-4 py-2.5 font-semibold">What</th>
                    <th className="px-4 py-2.5 font-semibold">Type</th>
                    <th className="px-4 py-2.5 font-semibold">Due</th>
                    <th className="px-4 py-2.5 text-right font-semibold">Amount</th>
                    <th className="px-4 py-2.5"></th>
                  </tr>
                </thead>
                <tbody>
                  {g.rows.map((row) => {
                    const late = daysOverdue(row, ageing.asOf);
                    return (
                      <tr
                        key={`${row.kind}-${row.id}`}
                        className="border-line-2 border-b last:border-0"
                      >
                        <td className="px-4 py-2.5 font-semibold">{row.label}</td>
                        <td className="px-4 py-2.5">
                          <Badge variant={row.kind === "expense" ? "default" : "blue"}>
                            {row.kind === "expense" ? "Expense" : "Purchase"}
                          </Badge>
                          {!row.costConfirmed && (
                            <Badge variant="amber" className="ml-1">
                              Not yet priced
                            </Badge>
                          )}
                        </td>
                        <td className="text-ink-3 px-4 py-2.5">
                          {row.dueOn ?? "—"}
                          {late > 0 && (
                            <span className="text-rush-red ml-1 font-semibold">
                              ({late}d late)
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono font-bold">
                          {row.costConfirmed ? "" : "≥ "}
                          {formatFils(row.totalFils)}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {row.kind === "expense" && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => setPaying(row)}
                            >
                              Mark paid
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Card>
          </div>
        ))}
    </div>
  );
}

/**
 * Pay an unpaid expense.
 *
 * The method is asked for again rather than assumed from what was recorded:
 * how a bill actually gets settled is often not known when it is entered, and
 * the method decides which account is debited. The target account is named and
 * its current → projected balance shown, with an explicit confirmation before
 * overdrawing the register — the same three safeguards B2-2 put on every other
 * form that moves money out.
 */
function PayForm({
  payable,
  registerBalanceFils,
  bankBalanceFils,
  methods,
  onDone,
}: {
  payable: Payable;
  registerBalanceFils: number;
  bankBalanceFils: number;
  methods: string[];
  onDone: () => void;
}) {
  const router = useRouter();
  const [method, setMethod] = useState(payable.method ?? "");
  const [paidOn, setPaidOn] = useState(todayInBahrain);
  const [confirmOverdraw, setConfirmOverdraw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const account = method ? methodToAccount(method) : null;
  const balanceFils =
    account === "register" ? registerBalanceFils : bankBalanceFils;
  const overdrawn =
    account !== null && accountWouldOverdraw(account, balanceFils, payable.totalFils);

  async function save() {
    if (!method) return;
    if (overdrawn && !confirmOverdraw) {
      setConfirmOverdraw(true);
      return;
    }
    setError(null);
    setLoading(true);
    const res = await fetch(`/api/money/expenses/${payable.id}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paidOn, method }),
    });
    setLoading(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    onDone();
    router.refresh();
  }

  return (
    <Card>
      <CardContent>
        <h3 className="mb-1 text-[15px] font-bold">
          Mark paid — {payable.label}
        </h3>
        <p className="text-ink-3 mb-4 text-sm">
          {formatFils(payable.totalFils)} BHD, recognised{" "}
          {payable.recognisedOn}
          {payable.dueOn ? `, due ${payable.dueOn}` : ""}. Paying it now records
          the money leaving on the date you give — the cost stays in its own
          period.
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="pay-method">Paid from</Label>
            <select
              id="pay-method"
              value={method}
              onChange={(e) => {
                setMethod(e.target.value);
                setConfirmOverdraw(false);
              }}
              className="border-line bg-card h-11 w-full rounded-xl border px-3 text-[15px]"
            >
              <option value="">Choose…</option>
              {methods.map((m) => (
                <option key={m} value={m}>
                  {m} — from {accountLabel(methodToAccount(m)).toLowerCase()}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="pay-date">Date the money moved</Label>
            <Input
              id="pay-date"
              type="date"
              value={paidOn}
              onChange={(e) => setPaidOn(e.target.value)}
            />
          </div>
        </div>

        {account && (
          <div className="mt-3">
            <AccountBalanceLine
              account={account}
              currentFils={balanceFils}
              deltaFils={-payable.totalFils}
            />
          </div>
        )}

        {confirmOverdraw && overdrawn && account && (
          <OverdrawNotice
            amountOutFils={payable.totalFils}
            registerBalanceFils={balanceFils}
          />
        )}

        {error && (
          <p className="text-rush-red mt-3 text-sm font-semibold">{error}</p>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          <Button onClick={save} disabled={!method || loading}>
            {loading
              ? "Saving…"
              : overdrawn && confirmOverdraw
                ? "Pay anyway"
                : "Mark paid"}
          </Button>
          <Button variant="secondary" onClick={onDone} disabled={loading}>
            Cancel
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
