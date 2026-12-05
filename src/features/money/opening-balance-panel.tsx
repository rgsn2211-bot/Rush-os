"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { OpeningBalance, CashAccount } from "@/types/money";
import { formatFils } from "@/lib/calculations/currency";
import { accountLabel } from "@/lib/calculations/payment-accounts";
import { todayInBahrain } from "@/lib/dates";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * What an account held before the ledger began.
 *
 * Sits beside the balance check because it answers a neighbouring question:
 * the check says "the books are wrong, here is the real figure today", and the
 * opening balance says "the books start here". Both are declarations about
 * reality rather than transactions, and both post one tagged, reversible
 * movement.
 *
 * Deliberately NOT presented as a way to make the accounts balance. The copy
 * says what it is for — a float, an account that already held money — and says
 * in as many words that a discrepancy is not one of those things, because
 * reaching for an opening balance to close a gap is how a plug figure gets into
 * a set of books and stays there.
 */
export function OpeningBalancePanel({
  opening,
}: {
  opening: { register: OpeningBalance | null; bank: OpeningBalance | null };
}) {
  const [editing, setEditing] = useState<CashAccount | null>(null);

  if (editing) {
    return (
      <OpeningBalanceForm
        account={editing}
        existing={opening[editing]}
        onDone={() => setEditing(null)}
      />
    );
  }

  const accounts: CashAccount[] = ["register", "bank"];

  return (
    <Card className="mt-6">
      <CardContent>
        <h3 className="mb-1 text-[15px] font-bold">Opening balances</h3>
        <p className="text-ink-3 mb-4 text-sm">
          What an account already held before this app started tracking it — a
          float left in the register, or a bank account with money in it on day
          one. It is added to every balance and every as-of figure.
        </p>

        <div className="space-y-2">
          {accounts.map((account) => {
            const o = opening[account];
            return (
              <div
                key={account}
                className="border-line-2 flex items-center gap-3 rounded-xl border px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-bold">
                    {accountLabel(account)}
                  </div>
                  {o ? (
                    <div className="text-ink-3 text-[13px]">
                      {formatFils(o.amountFils)} BHD as at {o.effectiveOn}
                      {o.note ? ` · ${o.note}` : ""}
                    </div>
                  ) : (
                    <div className="text-ink-3 text-[13px]">
                      None recorded — this account starts from its first
                      movement.
                    </div>
                  )}
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setEditing(account)}
                >
                  {o ? "Change" : "Set"}
                </Button>
              </div>
            );
          })}
        </div>

        <p className="text-ink-3 mt-4 text-xs">
          Not for fixing a difference between the books and the real money — a
          balance check above is for that, and it records what the difference
          was. An opening balance entered to close a gap becomes a permanent
          invented figure that no later count can distinguish from real cash.
        </p>
      </CardContent>
    </Card>
  );
}

function OpeningBalanceForm({
  account,
  existing,
  onDone,
}: {
  account: CashAccount;
  existing: OpeningBalance | null;
  onDone: () => void;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState(
    existing ? (existing.amountFils / 1000).toFixed(3) : "",
  );
  // The shop's own date, not the server's UTC date.
  const [effectiveOn, setEffectiveOn] = useState(
    existing?.effectiveOn ?? todayInBahrain(),
  );
  const [note, setNote] = useState(existing?.note ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsed = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(parsed);

  async function save() {
    setError(null);
    setLoading(true);
    const res = await fetch("/api/money/opening-balance", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        account,
        effectiveOn,
        amountBhd: parsed,
        note: note.trim() || undefined,
      }),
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

  async function remove() {
    if (!existing) return;
    setError(null);
    setLoading(true);
    const res = await fetch(
      `/api/money/opening-balance?id=${encodeURIComponent(existing.id)}`,
      { method: "DELETE" },
    );
    setLoading(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Delete failed");
      return;
    }
    onDone();
    router.refresh();
  }

  return (
    <Card className="mt-6">
      <CardContent>
        <h3 className="mb-1 text-[15px] font-bold">
          Opening balance — {accountLabel(account)}
        </h3>
        <p className="text-ink-3 mb-4 text-sm">
          The amount this account held on the date the books begin. Zero is a
          valid answer and is not the same as leaving it unset: it records that
          you checked and the account started empty.
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="ob-amount">Amount (BHD)</Label>
            <Input
              id="ob-amount"
              type="number"
              step="0.001"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.000"
            />
            {account === "bank" && (
              <p className="text-ink-3 mt-1 text-xs">
                A negative figure is allowed here — a bank account can start
                overdrawn.
              </p>
            )}
          </div>
          <div>
            <Label htmlFor="ob-date">As at</Label>
            <Input
              id="ob-date"
              type="date"
              value={effectiveOn}
              onChange={(e) => setEffectiveOn(e.target.value)}
            />
          </div>
        </div>

        <div className="mt-3">
          <Label htmlFor="ob-note">Note (optional)</Label>
          <Input
            id="ob-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. register float at opening"
          />
        </div>

        {error && (
          <p className="text-rush-red mt-3 text-sm font-semibold">{error}</p>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          <Button onClick={save} disabled={!valid || loading}>
            {loading ? "Saving…" : existing ? "Update" : "Save"}
          </Button>
          <Button variant="secondary" onClick={onDone} disabled={loading}>
            Cancel
          </Button>
          {existing && (
            <Button variant="ghost" onClick={remove} disabled={loading}>
              Remove
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
