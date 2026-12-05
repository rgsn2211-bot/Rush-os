"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type {
  CapitalPosition,
  CashAccount,
  CashMovement,
  OwnerCapitalEntry,
  OwnerCapitalKind,
} from "@/types/money";
import { formatFils, bhdToFils } from "@/lib/calculations/currency";
import { todayInBahrain } from "@/lib/dates";
import { accountWouldOverdraw } from "@/lib/calculations/payment-accounts";
import {
  AccountBalanceLine,
  OverdrawNotice,
} from "@/features/money/account-balance";
import { MetricCard } from "@/components/ui/metric-card";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Plus, Trash2, Wallet, Tag } from "lucide-react";

/**
 * The owner's own money: what has gone in, what has come out, and how much of
 * it is no longer sitting in an account.
 *
 * It lives on the Cash Log tab because that is where the movements it describes
 * are listed, and because the movements still waiting to be classified are
 * right there. No new route and no change to the navigation.
 */
export function CapitalPanel({
  position,
  entries,
  unclassified,
  totalMoneyFils,
  fundingGapFils,
  registerBalanceFils,
  bankBalanceFils,
}: {
  position: CapitalPosition;
  entries: OwnerCapitalEntry[];
  unclassified: CashMovement[];
  totalMoneyFils: number;
  fundingGapFils: number;
  registerBalanceFils: number;
  bankBalanceFils: number;
}) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function send(url: string, init: RequestInit) {
    setError(null);
    const res = await fetch(url, init);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Request failed");
      return false;
    }
    router.refresh();
    return true;
  }

  async function classify(id: string) {
    setBusyId(id);
    await send(`/api/money/cash-movements/${id}/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    setBusyId(null);
  }

  async function remove(id: string) {
    setBusyId(id);
    await send(`/api/money/capital/${id}`, { method: "DELETE" });
    setBusyId(null);
  }

  return (
    <Card className="mb-6">
      <CardContent>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-ink flex items-center gap-2 text-[15px] font-bold">
              <Wallet size={17} className="text-navy" />
              My Own Money
            </div>
            <p className="text-ink-3 mt-0.5 text-xs">
              Money you put into the shop and money you took out. Never counted
              as sales or as a cost.
            </p>
          </div>
          {!adding && (
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus size={15} className="mr-1" />
              Add Entry
            </Button>
          )}
        </div>

        <div className="mb-4 grid grid-cols-1 gap-3.5 sm:grid-cols-3">
          <MetricCard
            label="Put in"
            value={`${formatFils(position.contributedFils)} BHD`}
            accent="var(--color-rush-green)"
          />
          <MetricCard
            label="Taken out"
            value={`${formatFils(position.withdrawnFils)} BHD`}
            accent="var(--color-rush-red)"
          />
          <MetricCard
            label="My money in the shop"
            value={`${formatFils(position.netFils)} BHD`}
            accent="var(--color-navy)"
          />
        </div>

        {position.entryCount > 0 && (
          // The bridge between the two figures the Money page already shows.
          // Named for what it is and no more: cash that has left the accounts.
          // Calling it a loss would be wrong — stock and unpaid app sales are
          // in there too, and both come back.
          <div className="bg-bg mb-4 rounded-xl px-4 py-3">
            <div className="text-ink text-sm">
              You have put in{" "}
              <span className="font-mono font-bold">
                {formatFils(position.netFils)}
              </span>{" "}
              BHD. The register and bank now hold{" "}
              <span className="font-mono font-bold">
                {formatFils(totalMoneyFils)}
              </span>{" "}
              BHD.
            </div>
            <div className="text-ink-2 mt-1 text-xs leading-relaxed">
              {fundingGapFils > 0 ? (
                <>
                  <span className="font-mono font-bold">
                    {formatFils(fundingGapFils)}
                  </span>{" "}
                  BHD has left the accounts: it is in stock on the shelves, in
                  sales the delivery apps have not paid yet, and in losses. The
                  Profit page is where the loss itself is.
                </>
              ) : (
                <>
                  The accounts hold{" "}
                  <span className="font-mono font-bold">
                    {formatFils(-fundingGapFils)}
                  </span>{" "}
                  BHD more than you put in — trading has brought money in.
                </>
              )}
            </div>
          </div>
        )}

        {error && (
          <div className="bg-rush-red-bg text-rush-red mb-4 rounded-xl px-4 py-3 text-sm">
            {error}
          </div>
        )}

        {adding && (
          <CapitalForm
            registerBalanceFils={registerBalanceFils}
            bankBalanceFils={bankBalanceFils}
            onCancel={() => setAdding(false)}
            onSaved={() => setAdding(false)}
            onError={setError}
          />
        )}

        {unclassified.length > 0 && (
          <div className="border-line mb-4 rounded-xl border p-4">
            <div className="text-ink flex items-center gap-2 text-sm font-bold">
              <Tag size={15} className="text-rush-amber" />
              Is any of this your own money?
            </div>
            <p className="text-ink-3 mt-1 mb-3 text-xs leading-relaxed">
              These movements are in the books but have no label, so they are in
              no total above. Marking one moves no money and changes no balance
              — it only records what the money was, and you can undo it.
            </p>
            <div className="divide-line-2 divide-y">
              {unclassified.map((m) => (
                <div
                  key={m.id}
                  className="flex flex-wrap items-center gap-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-semibold">
                      {m.reason}
                    </div>
                    <div className="text-ink-3 text-[12px]">
                      {m.occurredOn} ·{" "}
                      {m.account === "bank" ? "Bank" : "Register"} · {m.method}
                    </div>
                  </div>
                  <div
                    className={`w-24 shrink-0 text-right font-mono text-sm font-bold ${
                      m.direction === "in" ? "text-rush-green" : "text-ink"
                    }`}
                  >
                    {m.direction === "in" ? "+" : "−"}
                    {formatFils(m.amountFils)}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busyId === m.id}
                    onClick={() => classify(m.id)}
                  >
                    {m.direction === "in" ? "I put this in" : "I took this out"}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}

        {entries.length === 0 ? (
          <p className="text-ink-3 text-sm">
            Nothing recorded yet. Add an entry, or label a movement above.
          </p>
        ) : (
          <div className="divide-line-2 divide-y">
            {entries.map((e) => (
              <div key={e.id} className="flex items-center gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold">
                    {e.kind === "contribution"
                      ? "Money I put in"
                      : "Money I took out"}
                  </div>
                  <div className="text-ink-3 text-[12px]">
                    {e.occurredOn} ·{" "}
                    {e.account === "bank" ? "Bank" : "Register"}
                    {e.note ? ` · ${e.note}` : ""}
                  </div>
                </div>
                {e.adoptedMovement && (
                  // Worth saying: removing this one keeps the movement, and
                  // removing the other kind does not.
                  <Badge>Labelled</Badge>
                )}
                <div
                  className={`w-24 shrink-0 text-right font-mono text-sm font-bold ${
                    e.kind === "contribution" ? "text-rush-green" : "text-ink"
                  }`}
                >
                  {e.kind === "contribution" ? "+" : "−"}
                  {formatFils(e.amountFils)}
                </div>
                <button
                  onClick={() => remove(e.id)}
                  disabled={busyId === e.id}
                  className="text-ink-3 hover:text-rush-red shrink-0"
                  aria-label={
                    e.adoptedMovement
                      ? "Remove this label and keep the movement"
                      : "Remove this entry and its movement"
                  }
                  title={
                    e.adoptedMovement
                      ? "Removes the label. The cash movement stays in the books."
                      : "Removes the entry and the cash movement it created."
                  }
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CapitalForm({
  registerBalanceFils,
  bankBalanceFils,
  onCancel,
  onSaved,
  onError,
}: {
  registerBalanceFils: number;
  bankBalanceFils: number;
  onCancel: () => void;
  onSaved: () => void;
  onError: (message: string | null) => void;
}) {
  const router = useRouter();
  const [kind, setKind] = useState<OwnerCapitalKind>("contribution");
  const [account, setAccount] = useState<CashAccount>("register");
  const [amount, setAmount] = useState("");
  // The shop's own date. Before 03:00 Bahrain time UTC is still on yesterday.
  const [occurredOn, setOccurredOn] = useState(todayInBahrain());
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmOverdraw, setConfirmOverdraw] = useState(false);

  const amountFils = bhdToFils(Number(amount) || 0);
  const currentFils =
    account === "register" ? registerBalanceFils : bankBalanceFils;
  const deltaFils = kind === "contribution" ? amountFils : -amountFils;
  const overdrawn =
    kind === "withdrawal" &&
    accountWouldOverdraw(account, amountFils, registerBalanceFils);

  async function save() {
    onError(null);
    if (!(Number(amount) > 0)) {
      onError("Enter an amount greater than 0.");
      return;
    }
    // A till cannot hold less than nothing. Ask once; the owner may know
    // something the ledger does not.
    if (overdrawn && !confirmOverdraw) {
      setConfirmOverdraw(true);
      return;
    }
    setSaving(true);
    const res = await fetch("/api/money/capital", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind,
        account,
        amountBhd: Number(amount),
        occurredOn,
        note: note.trim() || undefined,
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      onError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    router.refresh();
    onSaved();
  }

  return (
    <div className="border-line mb-4 rounded-xl border p-4">
      <div className="mb-3 flex gap-3">
        {(
          [
            ["contribution", "I put money in"],
            ["withdrawal", "I took money out"],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            onClick={() => {
              setKind(k);
              setConfirmOverdraw(false);
            }}
            className={`flex-1 rounded-xl border px-3 py-2.5 text-sm font-semibold transition-colors ${
              kind === k
                ? "border-navy bg-navy text-white"
                : "border-line text-ink-2 bg-card"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="cap-amount">Amount (BHD)</Label>
          <Input
            id="cap-amount"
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
          <Label htmlFor="cap-account">
            {kind === "contribution" ? "Put into" : "Taken from"}
          </Label>
          <Select
            id="cap-account"
            value={account}
            onChange={(e) => {
              setAccount(e.target.value as CashAccount);
              setConfirmOverdraw(false);
            }}
          >
            <option value="register">Register (cash)</option>
            <option value="bank">Bank account</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="cap-date">Date the money moved</Label>
          <Input
            id="cap-date"
            type="date"
            value={occurredOn}
            onChange={(e) => setOccurredOn(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="cap-note">Note (optional)</Label>
          <Input
            id="cap-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What it was for"
          />
        </div>
      </div>

      <AccountBalanceLine
        account={account}
        currentFils={currentFils}
        deltaFils={deltaFils}
        className="mt-3"
      />

      <OverdrawNotice
        amountOutFils={kind === "withdrawal" ? amountFils : 0}
        registerBalanceFils={registerBalanceFils}
        remedy="If you took it from the bank, choose the bank above."
        className="mt-2"
      />

      <p className="text-ink-3 mt-3 text-xs leading-relaxed">
        This is not a sale and not a cost, so it never changes your profit. It
        changes the account balance and nothing else.
      </p>

      <div className="mt-4 flex gap-3">
        <Button size="sm" onClick={save} disabled={saving}>
          {saving
            ? "Saving..."
            : overdrawn && confirmOverdraw
              ? "Record anyway"
              : "Record"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={onCancel}
          disabled={saving}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
