"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type {
  BankReconciliation,
  CashAccount,
  CashMovement,
  ReconciliationWorksheet,
} from "@/types/money";
import { formatFils, bhdToFils } from "@/lib/calculations/currency";
import { unexplainedFils } from "@/lib/calculations/reconciliation";
import { Card, CardContent } from "@/components/ui/card";
import { MetricCard } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { Check, Trash2, AlertTriangle } from "lucide-react";

/**
 * Reconcile an account against its statement.
 *
 * The figures are kept apart on purpose. "Adjust Balances" asks what the
 * account really holds and posts the difference, which is all a balance check
 * can do — and both bank checks in the live books did exactly that, putting
 * 174.099 BHD into the P&L as "other" between them. This page separates the
 * part of a difference that is simply waiting for the bank from the part that
 * is a transaction nobody recorded, and posts nothing either way.
 */
export function ReconcileView({
  worksheet,
  history,
}: {
  worksheet: ReconciliationWorksheet;
  history: BankReconciliation[];
}) {
  const router = useRouter();
  const [statementBhd, setStatementBhd] = useState(
    worksheet.last && worksheet.last.asOf === worksheet.asOf
      ? (worksheet.last.statementBalanceFils / 1000).toFixed(3)
      : "",
  );
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // What the bank would have confirmed once this session's ticks are saved.
  const tickedNetFils = worksheet.outstanding
    .filter((m) => ticked.has(m.id))
    .reduce(
      (sum, m) => sum + (m.direction === "in" ? m.amountFils : -m.amountFils),
      0,
    );
  const projectedClearedFils = worksheet.clearedBalanceFils + tickedNetFils;
  const statementEntered = statementBhd.trim() !== "";
  const statementFils = bhdToFils(Number(statementBhd) || 0);
  const residueFils = unexplainedFils(statementFils, projectedClearedFils);
  const stillOutstandingFils = worksheet.outstandingNetFils - tickedNetFils;

  function toggle(id: string) {
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function complete() {
    setError(null);
    if (!statementEntered) {
      setError("Enter the closing balance from the statement first.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/money/reconciliation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        account: worksheet.account,
        asOf: worksheet.asOf,
        statementBalanceBhd: Number(statementBhd),
        clearMovementIds: [...ticked],
        note: note.trim() || undefined,
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    setTicked(new Set());
    setNote("");
    router.refresh();
  }

  async function unclear(id: string) {
    setBusyId(id);
    setError(null);
    const res = await fetch(`/api/money/cash-movements/${id}/unclear`, {
      method: "POST",
    });
    setBusyId(null);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to update");
      return;
    }
    router.refresh();
  }

  async function removeSignoff(id: string) {
    setBusyId(id);
    setError(null);
    const res = await fetch(`/api/money/reconciliation/${id}`, {
      method: "DELETE",
    });
    setBusyId(null);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Delete failed");
      return;
    }
    router.refresh();
  }

  return (
    <div>
      <AccountDatePicker account={worksheet.account} asOf={worksheet.asOf} />

      {worksheet.drift && worksheet.last && (
        <div className="bg-rush-amber-bg mb-5 flex gap-3 rounded-xl px-4 py-3">
          <AlertTriangle
            size={18}
            className="text-rush-amber mt-0.5 shrink-0"
          />
          <div className="text-sm">
            <div className="text-ink font-semibold">
              The {worksheet.last.asOf} reconciliation no longer matches the
              books
            </div>
            <div className="text-ink-2 mt-0.5 text-xs leading-relaxed">
              It was signed off against{" "}
              <span className="font-mono">
                {formatFils(worksheet.last.bookBalanceFils)}
              </span>{" "}
              BHD in the books; that date now reads{" "}
              <span className="font-mono">
                {formatFils(
                  worksheet.last.bookBalanceFils +
                    worksheet.drift.bookDeltaFils,
                )}
              </span>{" "}
              BHD — a change of{" "}
              <span className="font-mono font-bold">
                {signed(worksheet.drift.bookDeltaFils)}
              </span>
              {worksheet.drift.clearedDeltaFils !== 0 && (
                <>
                  , and what the bank had confirmed by{" "}
                  <span className="font-mono font-bold">
                    {signed(worksheet.drift.clearedDeltaFils)}
                  </span>
                </>
              )}
              . A movement was entered or changed behind it, so reconcile that
              date again.
            </div>
          </div>
        </div>
      )}

      <div className="mb-5 grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <MetricCard
          label={`My books on ${worksheet.asOf}`}
          value={`${formatFils(worksheet.bookBalanceFils)} BHD`}
          accent="var(--color-navy)"
        />
        <MetricCard
          label="Bank has confirmed"
          value={`${formatFils(projectedClearedFils)} BHD`}
          accent="var(--color-rush-green)"
        />
        <MetricCard
          label="Waiting for the bank"
          value={`${signed(stillOutstandingFils)} BHD`}
          accent="var(--color-rush-amber)"
        />
      </div>

      <Card className="mb-5">
        <CardContent>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="stmt">
                Closing balance on the statement (BHD)
              </Label>
              <Input
                id="stmt"
                type="number"
                step="0.001"
                value={statementBhd}
                onChange={(e) => setStatementBhd(e.target.value)}
                placeholder="0.000"
                className="font-mono"
              />
            </div>
            <div>
              <Label htmlFor="recon-note">Note (optional)</Label>
              <Input
                id="recon-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="e.g. September statement"
              />
            </div>
          </div>

          {statementEntered && (
            <div
              className={`mt-4 rounded-xl px-4 py-3 ${
                residueFils === 0 ? "bg-rush-green-bg" : "bg-rush-red-bg"
              }`}
            >
              {residueFils === 0 ? (
                <div className="text-rush-green text-sm font-semibold">
                  Everything on the statement is in your books. Nothing
                  unexplained.
                </div>
              ) : (
                <>
                  <div className="text-rush-red text-sm font-semibold">
                    <span className="font-mono">
                      {formatFils(Math.abs(residueFils))}
                    </span>{" "}
                    BHD on the statement has no movement in your books
                    {residueFils > 0 ? " (money in)" : " (money out)"}.
                  </div>
                  {/*
                    The whole reason this page exists. Both bank checks in the
                    live books absorbed their gap: 174.099 BHD, which is the
                    entire "other P&L" line on the Profit report — and the
                    larger one's note named a 170.000 bill, leaving 1.771 that
                    even its author did not explain.
                  */}
                  <div className="text-ink-2 mt-1.5 text-xs leading-relaxed">
                    Find it and record it — as the expense, purchase or transfer
                    it was — and it lands in the right month and the right
                    category. Writing it off on{" "}
                    <strong>Adjust Balances</strong> instead puts it in
                    &ldquo;other&rdquo;, where 174.099 BHD of this shop&apos;s
                    recorded loss already sits with nothing to say what it was.
                  </div>
                </>
              )}
            </div>
          )}

          {error && (
            <div className="bg-rush-red-bg text-rush-red mt-4 rounded-xl px-4 py-3 text-sm">
              {error}
            </div>
          )}

          <div className="mt-4">
            <Button onClick={complete} disabled={saving}>
              <Check size={16} className="mr-1.5" />
              {saving ? "Saving..." : "Save reconciliation"}
            </Button>
            <p className="text-ink-3 mt-2 text-xs">
              Saving records what the statement said and ticks off the lines
              below. It never moves money.
            </p>
          </div>
        </CardContent>
      </Card>

      <div className="mb-2 text-ink-3 text-xs font-bold tracking-wider uppercase">
        Tick what the statement shows
      </div>
      {worksheet.outstanding.length === 0 ? (
        <EmptyState
          message={`Every movement up to ${worksheet.asOf} is already ticked off.`}
        />
      ) : (
        <Card className="mb-6 p-0">
          {worksheet.outstanding.map((m, i) => (
            <label
              key={m.id}
              className={`hover:bg-bg flex cursor-pointer items-center gap-4 px-5 py-3 ${
                i > 0 ? "border-line-2 border-t" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={ticked.has(m.id)}
                onChange={() => toggle(m.id)}
                className="h-5 w-5 shrink-0"
              />
              <MovementLine m={m} />
            </label>
          ))}
        </Card>
      )}

      {worksheet.cleared.length > 0 && (
        <>
          <div className="mb-2 text-ink-3 text-xs font-bold tracking-wider uppercase">
            Already confirmed by the bank
          </div>
          <Card className="mb-6 p-0">
            {worksheet.cleared.map((m, i) => (
              <div
                key={m.id}
                className={`flex items-center gap-4 px-5 py-3 ${
                  i > 0 ? "border-line-2 border-t" : ""
                }`}
              >
                <Check size={18} className="text-rush-green shrink-0" />
                <MovementLine m={m} />
                <button
                  onClick={() => unclear(m.id)}
                  disabled={busyId === m.id}
                  className="text-ink-3 hover:text-navy shrink-0 text-[11px] font-semibold"
                  title="The bank did not show this after all"
                >
                  Untick
                </button>
              </div>
            ))}
          </Card>
        </>
      )}

      <div className="mb-2 text-ink-3 text-xs font-bold tracking-wider uppercase">
        Past reconciliations
      </div>
      {history.length === 0 ? (
        <EmptyState message="No account has been reconciled against a statement yet." />
      ) : (
        <Card className="p-0">
          {history.map((r, i) => (
            <div
              key={r.id}
              className={`flex flex-wrap items-center gap-3 px-5 py-3 ${
                i > 0 ? "border-line-2 border-t" : ""
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold">
                  {r.account === "bank" ? "Bank" : "Register"} · {r.asOf}
                </div>
                <div className="text-ink-3 text-[12.5px]">
                  Statement {formatFils(r.statementBalanceFils)} · books{" "}
                  {formatFils(r.bookBalanceFils)} · confirmed{" "}
                  {formatFils(r.clearedBalanceFils)}
                  {r.note ? ` · ${r.note}` : ""}
                </div>
              </div>
              {r.unexplainedFils === 0 ? (
                <Badge variant="green">Clean</Badge>
              ) : (
                <Badge variant="red">
                  {formatFils(Math.abs(r.unexplainedFils))} unexplained
                </Badge>
              )}
              <button
                onClick={() => removeSignoff(r.id)}
                disabled={busyId === r.id}
                className="text-ink-3 hover:text-rush-red shrink-0"
                aria-label="Remove this reconciliation"
                title="Removes the record. The ticks on the movements stay."
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

function MovementLine({ m }: { m: CashMovement }) {
  return (
    <>
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-semibold">{m.reason}</div>
        <div className="text-ink-3 text-[12.5px]">
          {m.occurredOn} · {m.method}
          {m.sourceType ? ` · ${m.sourceType.replace(/_/g, " ")}` : ""}
        </div>
      </div>
      <div
        className={`w-28 shrink-0 text-right font-mono text-sm font-bold ${
          m.direction === "in" ? "text-rush-green" : "text-ink"
        }`}
      >
        {m.direction === "in" ? "+" : "−"}
        {formatFils(m.amountFils)}
      </div>
    </>
  );
}

/** Account and statement date live in the URL, so the server does the sums. */
function AccountDatePicker({
  account,
  asOf,
}: {
  account: CashAccount;
  asOf: string;
}) {
  const router = useRouter();

  function go(next: { account?: CashAccount; asOf?: string }) {
    const params = new URLSearchParams({
      account: next.account ?? account,
      asOf: next.asOf ?? asOf,
    });
    router.push(`/owner/money/reconcile?${params.toString()}`);
  }

  return (
    <div className="mb-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
      <div>
        <Label htmlFor="recon-account">Account</Label>
        <Select
          id="recon-account"
          value={account}
          onChange={(e) => go({ account: e.target.value as CashAccount })}
        >
          <option value="bank">Bank account</option>
          <option value="register">Register (cash)</option>
        </Select>
      </div>
      <div>
        <Label htmlFor="recon-asof">Statement closing date</Label>
        <Input
          id="recon-asof"
          type="date"
          value={asOf}
          onChange={(e) => go({ asOf: e.target.value })}
        />
      </div>
    </div>
  );
}

function signed(fils: number): string {
  return `${fils < 0 ? "−" : ""}${formatFils(Math.abs(fils))}`;
}
