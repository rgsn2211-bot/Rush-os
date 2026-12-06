"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { EXPENSE_CATEGORIES } from "@/types/money";
import type { ExpenseWithLines } from "@/types/money";
import {
  formatBhd,
  bhdToFils,
  formatFils,
  filsToBhd,
} from "@/lib/calculations/currency";
import { todayInBahrain } from "@/lib/dates";
import { newIdempotencyKey } from "@/lib/idempotency";
import {
  wouldOverdrawRegister,
  methodToAccount,
} from "@/lib/calculations/payment-accounts";
import {
  PaymentMethodField,
  NO_METHOD,
} from "@/features/money/payment-method-field";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Plus, X, Check } from "lucide-react";

interface Line {
  id: number;
  category: string;
  amount: string;
  description: string;
}

let nextId = 1;

/**
 * No category is pre-selected, for the same reason no payment method is
 * (B2-2): the form used to default to `EXPENSE_CATEGORIES[0]`, and a silent
 * default on a classification is how 1,250.000 BHD of salary ended up filed
 * under Rent. The owner chooses, or the line will not save.
 */
export const NO_CATEGORY = "";

function blankLine(): Line {
  return { id: nextId++, category: NO_CATEGORY, amount: "", description: "" };
}

/**
 * The vocabulary, plus whatever this line is already set to if that value is
 * not in it. An expense saved before the two lists were merged — or by a path
 * that wrote free text — must stay editable without the dropdown silently
 * re-categorising it the moment the owner opens the form to fix something else.
 */
function categoryOptionsFor(current: string): readonly string[] {
  if (current === NO_CATEGORY) return EXPENSE_CATEGORIES;
  if ((EXPENSE_CATEGORIES as readonly string[]).includes(current)) {
    return EXPENSE_CATEGORIES;
  }
  return [...EXPENSE_CATEGORIES, current];
}

/**
 * Fils as a plain decimal for a number input. `formatFils` cannot be used:
 * it groups thousands, and "1,234.500" is not a valid number input value.
 */
function filsToBhdInput(fils: number): string {
  return filsToBhd(fils).toFixed(3);
}

/** An existing expense's lines, as editable strings. */
function linesFrom(expense: ExpenseWithLines): Line[] {
  return expense.lines.map((l) => ({
    id: nextId++,
    category: l.category,
    amount: filsToBhdInput(l.amountFils),
    description: l.description ?? "",
  }));
}

export function ExpenseForm({
  onDone,
  registerBalanceFils,
  bankBalanceFils,
  expense,
}: {
  onDone: () => void;
  registerBalanceFils: number;
  bankBalanceFils: number;
  /**
   * Given, the form edits that expense in place instead of creating one. The
   * expense keeps its id and its history: correcting a wrong payment method
   * used to mean deleting the record and typing it again.
   */
  expense?: ExpenseWithLines;
}) {
  const editing = expense !== undefined;
  const router = useRouter();
  // The shop's own date, not the server's UTC date. Before 03:00 Bahrain time
  // UTC is still on yesterday, so `new Date().toISOString()` dated an expense a
  // day early.
  const [recognisedOn, setRecognisedOn] = useState(
    expense ? expense.recognisedOn : todayInBahrain,
  );
  // One date covers a receipt paid on the spot, which is nearly every expense
  // here. The other two only appear when they differ, so the daily flow does
  // not get heavier for the common case.
  const [showDates, setShowDates] = useState(
    expense !== undefined &&
      (expense.dueOn !== null || expense.paidOn !== expense.recognisedOn),
  );
  const [dueOn, setDueOn] = useState(expense?.dueOn ?? "");
  const [paid, setPaid] = useState(expense ? expense.paidOn !== null : true);
  const [paidOn, setPaidOn] = useState(expense?.paidOn ?? "");
  // No default: the owner must choose. It used to open on "Cash", which was
  // wrong for 39 of the 40 expenses ever recorded and put a 99.500 BHD bank
  // payment through the till on 2026-09-26.
  // Editing starts from what was recorded; creating starts from nothing chosen.
  const [method, setMethod] = useState<string>(expense?.method ?? NO_METHOD);
  const [note, setNote] = useState(expense?.note ?? "");
  const [lines, setLines] = useState<Line[]>(
    expense ? linesFrom(expense) : [blankLine(), blankLine()],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOverdraw, setConfirmOverdraw] = useState(false);
  // One key per attempt, held across retries so a double-click or a retried
  // request records the expense once. Editing needs none: the PATCH targets an
  // existing id, so repeating it is already harmless.
  const [submitKey, setSubmitKey] = useState(newIdempotencyKey);

  const total = lines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const totalFils = bhdToFils(total);

  // Collapsed, the money moved on the day the cost belongs to. Expanded and
  // marked unpaid, no money has moved at all.
  const effectivePaidOn = !showDates
    ? recognisedOn
    : paid
      ? paidOn || recognisedOn
      : null;
  const unpaid = effectivePaidOn === null;

  // When editing, the expense's existing movement is already inside the shown
  // balances. Projecting the new total against them unchanged would count this
  // expense twice, so the old movement is added back first — against the
  // account it is currently on, which may not be the account it is moving to.
  const priorFils = expense ? expense.totalFils : 0;
  const priorAccount = expense ? methodToAccount(expense.method) : null;
  const registerBase =
    priorAccount === "register" ? registerBalanceFils + priorFils : registerBalanceFils;
  const bankBase =
    priorAccount === "bank" ? bankBalanceFils + priorFils : bankBalanceFils;

  // An unpaid expense debits nothing, so there is nothing to overdraw.
  const overdrawn =
    !unpaid && wouldOverdrawRegister(method, totalFils, registerBase);

  function updateLine(id: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }

  async function handleSave() {
    setError(null);
    const validLines = lines
      .filter((l) => Number(l.amount) > 0)
      .map((l) => ({
        category: l.category,
        amountBhd: Number(l.amount),
        description: l.description.trim() || undefined,
      }));

    if (validLines.length === 0) {
      setError("Add at least one expense line with an amount.");
      return;
    }

    if (validLines.some((l) => l.category === NO_CATEGORY)) {
      setError(
        "Choose a category for every line, so the expense lands in the right place on the Profit report.",
      );
      return;
    }

    if (method === NO_METHOD) {
      setError("Choose how this was paid, so it comes out of the right account.");
      return;
    }

    // An overdrawn till almost always means the method is wrong, not that the
    // shop really paid that much cash. Ask once rather than silently allowing
    // it — but allow it, because the owner knows things the ledger does not.
    if (overdrawn && !confirmOverdraw) {
      setConfirmOverdraw(true);
      return;
    }

    setLoading(true);
    const res = await fetch(
      editing ? `/api/money/expenses/${expense.id}` : "/api/money/expenses",
      {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: editing ? undefined : submitKey,
          recognisedOn,
          dueOn: showDates && dueOn ? dueOn : undefined,
          paidOn: effectivePaidOn,
          method,
          note: note.trim() || undefined,
          lines: validLines,
        }),
      },
    );
    setLoading(false);

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }

    // A fresh key for anything recorded next, so a genuinely second payment of
    // the same amount on the same day is not mistaken for a replay.
    setSubmitKey(newIdempotencyKey());
    router.refresh();
    onDone();
  }

  return (
    <div className="max-w-3xl">
      <button
        onClick={onDone}
        className="text-ink-3 hover:text-ink mb-4 inline-flex items-center gap-1.5 text-sm"
      >
        ← Back to Money
      </button>
      <h1 className="text-ink mb-1 text-2xl font-bold">
        {editing ? "Edit Expense" : "New Expense"}
      </h1>
      <p className="text-ink-2 mb-5 text-sm">
        {editing
          ? "The expense keeps its record. Changing the payment method moves the money to the right account for you."
          : "Normal expenses hit both cash flow and the P&L. One receipt can split across categories."}
      </p>

      <Card className="mb-4">
        <CardContent>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <Label htmlFor="date">
                {showDates ? "Cost belongs to" : "Date"}
              </Label>
              <Input
                id="date"
                type="date"
                value={recognisedOn}
                onChange={(e) => setRecognisedOn(e.target.value)}
              />
              <button
                type="button"
                onClick={() => setShowDates((v) => !v)}
                className="text-ink-3 hover:text-ink mt-1.5 text-xs font-semibold"
              >
                {showDates
                  ? "Paid on the same day"
                  : "Due or paid on another date?"}
              </button>
            </div>
            <PaymentMethodField
              method={method}
              onChange={(m) => {
                setMethod(m);
                setConfirmOverdraw(false);
              }}
              amountFils={unpaid ? 0 : totalFils}
              registerBalanceFils={registerBase}
              bankBalanceFils={bankBase}
            />
            <div>
              <Label htmlFor="note">Notes</Label>
              <Input
                id="note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="optional"
              />
            </div>
          </div>

          {showDates && (
            <div className="border-line-2 mt-4 border-t pt-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <Label htmlFor="due">Due date</Label>
                  <Input
                    id="due"
                    type="date"
                    value={dueOn}
                    onChange={(e) => setDueOn(e.target.value)}
                  />
                  <p className="text-ink-3 mt-1.5 text-xs">
                    Optional. Used for ageing unpaid bills.
                  </p>
                </div>
                <div>
                  <Label htmlFor="paidon">Money actually left on</Label>
                  <Input
                    id="paidon"
                    type="date"
                    value={paid ? paidOn || recognisedOn : ""}
                    disabled={!paid}
                    onChange={(e) => {
                      setPaidOn(e.target.value);
                      setConfirmOverdraw(false);
                    }}
                  />
                  <p className="text-ink-3 mt-1.5 text-xs">
                    The real date, not the period. Paying August&apos;s rent in
                    November means the cash left in November.
                  </p>
                </div>
                <label className="bg-bg flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-3">
                  <input
                    type="checkbox"
                    checked={!paid}
                    onChange={(e) => {
                      setPaid(!e.target.checked);
                      setConfirmOverdraw(false);
                    }}
                    className="mt-0.5 h-5 w-5 shrink-0"
                  />
                  <span>
                    <span className="text-ink block text-sm font-semibold">
                      Not paid yet
                    </span>
                    <span className="text-ink-3 block text-xs">
                      The cost counts in its period, but no money moves until
                      you record the payment.
                    </span>
                  </span>
                </label>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="text-[15px] font-bold">Expense lines</CardHeader>
        <CardContent>
          {lines.map((l) => (
            <div
              key={l.id}
              className="mb-3 grid grid-cols-1 gap-2.5 sm:grid-cols-[1.2fr_1fr_2fr_auto] sm:items-end"
            >
              <div>
                <Label className="sm:hidden">Category</Label>
                <Select
                  value={l.category}
                  onChange={(e) => updateLine(l.id, { category: e.target.value })}
                >
                  <option value={NO_CATEGORY}>Choose a category…</option>
                  {categoryOptionsFor(l.category).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label className="sm:hidden">Amount (BHD)</Label>
                <Input
                  type="number"
                  min="0"
                  step="0.001"
                  value={l.amount}
                  onChange={(e) => updateLine(l.id, { amount: e.target.value })}
                  placeholder="0.000"
                  className="font-mono"
                />
              </div>
              <div>
                <Label className="sm:hidden">Description</Label>
                <Input
                  value={l.description}
                  onChange={(e) =>
                    updateLine(l.id, { description: e.target.value })
                  }
                  placeholder="optional"
                />
              </div>
              <Button
                variant="secondary"
                size="icon"
                onClick={() =>
                  setLines((ls) =>
                    ls.length > 1 ? ls.filter((x) => x.id !== l.id) : ls,
                  )
                }
                aria-label="Remove line"
              >
                <X size={16} />
              </Button>
            </div>
          ))}
          <Button
            variant="secondary"
            full
            className="mt-2 border-dashed"
            onClick={() => setLines((ls) => [...ls, blankLine()])}
          >
            <Plus size={16} className="mr-1.5" />
            Add expense line
          </Button>

          <div className="bg-bg mt-4 flex items-center justify-between rounded-xl px-4 py-3">
            <span className="text-ink-2 text-sm font-semibold">Total</span>
            <span className="text-ink font-mono font-bold">
              {formatBhd(total)} BHD
            </span>
          </div>
        </CardContent>
      </Card>

      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-4 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {confirmOverdraw && overdrawn && (
        <div className="border-rush-red/30 bg-rush-red-bg mt-4 rounded-xl border px-4 py-3 text-sm">
          <p className="text-rush-red font-semibold">
            This will take the register below zero.
          </p>
          <p className="text-ink-2 mt-1">
            The register holds{" "}
            <span className="tabular-nums">{formatFils(registerBase)}</span>{" "}
            BHD. Paying <span className="tabular-nums">{formatBhd(total)}</span>{" "}
            BHD in cash leaves it at{" "}
            <span className="tabular-nums font-semibold">
              {formatFils(registerBase - totalFils)}
            </span>{" "}
            BHD. A till cannot really hold less than nothing, so this usually
            means the payment came from the bank. Save it anyway only if the cash
            genuinely left the register and something else is missing from the
            log.
          </p>
        </div>
      )}

      <div className="mt-5 flex gap-3">
        <Button size="lg" onClick={handleSave} disabled={loading}>
          <Check size={18} className="mr-1.5" />
          {loading
            ? "Saving..."
            : confirmOverdraw && overdrawn
              ? "Save anyway"
              : editing
                ? "Save Changes"
                : "Save Expense"}
        </Button>
        <Button variant="ghost" size="lg" onClick={onDone} disabled={loading}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
