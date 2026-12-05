"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type {
  LedgerChannel,
  SettlementLedger,
  SettlementPayment,
} from "@/types/money";
import { formatFils } from "@/lib/calculations/currency";
import { todayInBahrain } from "@/lib/dates";
import { newIdempotencyKey } from "@/lib/idempotency";
import {
  FEE_KINDS_FOR_CHANNEL,
  FEE_KIND_HINTS,
  FEE_KIND_LABELS,
  feeReachesPl,
  type FeeKind,
} from "@/lib/calculations/settlement-fees";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/ui/empty-state";
import { Plus, Trash2 } from "lucide-react";

/**
 * Running-total settlement ledger for a channel. The pooled "should have" comes
 * from the app's pending per-day amounts; the owner records payouts received
 * (money in) and commission kept by the provider (money lost). Both draw down
 * what's still owed, so the owner can see how much commission was taken.
 */
export function SettlementLedger({
  channel,
  ledgers,
}: {
  channel: LedgerChannel;
  ledgers: SettlementLedger[];
}) {
  const mine = ledgers.filter((l) => l.channel === channel);
  const [platform, setPlatform] = useState<string | null>(
    channel === "delivery" ? (mine[0]?.platform ?? null) : null,
  );

  const active =
    channel === "delivery"
      ? mine.find((l) => l.platform === platform)
      : mine[0];

  const empty: SettlementLedger = {
    channel,
    platform,
    shouldHaveFils: 0,
    receivedFils: 0,
    commissionFils: 0,
    stillOwedFils: 0,
    outstandingDays: [],
    periodAccruedFils: 0,
    periodReceivedFils: 0,
    periodCommissionFils: 0,
    asOf: todayInBahrain(),
    payments: [],
  };
  const ledger = active ?? empty;

  return (
    <div>
      {channel === "delivery" && mine.length > 0 && (
        <div className="bg-bg mb-4 inline-flex flex-wrap rounded-xl p-1">
          {mine.map((l) => (
            <button
              key={l.platform ?? "delivery"}
              onClick={() => setPlatform(l.platform)}
              className={`rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors ${
                (platform ?? mine[0]?.platform) === l.platform
                  ? "text-navy bg-card shadow-sm"
                  : "text-ink-3"
              }`}
            >
              {l.platform ?? "Delivery"}
            </button>
          ))}
        </div>
      )}

      {channel === "delivery" && mine.length === 0 ? (
        <EmptyState message="No delivery settlements yet. They appear here after you approve daily closings with delivery sales." />
      ) : (
        <>
          <LedgerSummary ledger={ledger} />
          <OutstandingDays ledger={ledger} />
          <Forms
            channel={channel}
            platform={ledger.platform}
            payments={ledger.payments}
          />
          <History payments={ledger.payments} />
        </>
      )}
    </div>
  );
}

/**
 * Two rows, because they answer two different questions.
 *
 * The top row is the POSITION: everything ever accrued, received and kept, as
 * at the end of the selected period. It is not this month's figure and does not
 * shrink when a shorter period is picked — a debt is carried forward.
 *
 * The bottom row is this period's ACTIVITY. Those are the figures that belong
 * in a dated table, and before this they were not shown at all: the page
 * displayed the lifetime position under column headings that looked like a
 * month's, which is how a 5,520.729 BHD lifetime accrual read as money
 * currently owed.
 */
function LedgerSummary({ ledger }: { ledger: SettlementLedger }) {
  const hasFlow =
    ledger.periodAccruedFils !== 0 ||
    ledger.periodReceivedFils !== 0 ||
    ledger.periodCommissionFils !== 0;
  return (
    <div className="mb-5">
      <div className="text-ink-3 mb-2 text-xs font-semibold uppercase">
        Position as at {ledger.asOf}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Should have" value={ledger.shouldHaveFils} />
        <Tile
          label="Received"
          value={ledger.receivedFils}
          color="text-rush-green"
        />
        <Tile
          label="Commission"
          value={ledger.commissionFils}
          color="text-rush-red"
        />
        <Tile
          label="Still owed"
          value={ledger.stillOwedFils}
          color="text-rush-amber"
          strong
        />
      </div>

      {hasFlow && (
        <>
          <div className="text-ink-3 mt-4 mb-2 text-xs font-semibold uppercase">
            In the selected period
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile label="Accrued" value={ledger.periodAccruedFils} />
            <Tile
              label="Received"
              value={ledger.periodReceivedFils}
              color="text-rush-green"
            />
            <Tile
              label="Commission"
              value={ledger.periodCommissionFils}
              color="text-rush-red"
            />
          </div>
          <p className="text-ink-3 mt-2 text-xs">
            Commission is apportioned by day, so a fee covering dates either
            side of the period edge counts only for the days inside it.
          </p>
        </>
      )}

      <p className="text-ink-3 mt-3 text-xs">
        Still owed is the sum of what is left on each individual day, listed
        below — not the three figures above subtracted from one another.
      </p>
    </div>
  );
}

/**
 * The days with money still on them, oldest first.
 *
 * This list is the point of the whole change. The channel total was already
 * roughly right; what the owner could not do was ask a platform about a
 * specific day, because all 560 accrued days read `pending` whether they had
 * been paid or not. Jahez has owed 10.385 BHD across nine days since
 * 2026-07-13 — five months — and nothing on any screen said which nine.
 *
 * Only the oldest few are shown with a count of the rest: a long tail of
 * recent days is normal (platforms pay in arrears) and burying the aged ones
 * under it would defeat the purpose.
 */
function OutstandingDays({ ledger }: { ledger: SettlementLedger }) {
  const [expanded, setExpanded] = useState(false);
  const days = ledger.outstandingDays;
  if (days.length === 0) {
    return (
      <Card className="mb-5 p-4">
        <p className="text-rush-green text-sm font-semibold">
          Every accrued day has been settled.
        </p>
      </Card>
    );
  }

  const shown = expanded ? days : days.slice(0, 5);
  // A platform paying in arrears always has recent days outstanding; a day
  // older than this is one to ask about.
  const AGED_DAYS = 30;
  const aged = days.filter((d) => d.ageDays >= AGED_DAYS);

  return (
    <Card className="mb-5 p-0">
      <div className="border-line-2 flex items-center justify-between border-b px-4 py-3">
        <div>
          <div className="text-[13px] font-bold">
            {days.length} day{days.length === 1 ? "" : "s"} still owed
          </div>
          <div className="text-ink-3 text-xs">
            {aged.length > 0
              ? `${aged.length} of them older than ${AGED_DAYS} days`
              : "all within the last month"}
          </div>
        </div>
        <div className="text-rush-amber font-mono text-[15px] font-bold">
          {formatFils(ledger.stillOwedFils)}
        </div>
      </div>

      <table className="w-full text-sm">
        <thead>
          <tr className="border-line-2 text-ink-3 border-b text-left text-xs">
            <th className="px-4 py-2 font-semibold">Sales date</th>
            <th className="px-4 py-2 text-right font-semibold">Accrued</th>
            <th className="px-4 py-2 text-right font-semibold">Settled</th>
            <th className="px-4 py-2 text-right font-semibold">Outstanding</th>
            <th className="px-4 py-2 text-right font-semibold">Age</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((d) => (
            <tr
              key={d.settlementId}
              className="border-line-2 border-b last:border-0"
            >
              <td className="px-4 py-2 font-semibold">{d.salesDate}</td>
              <td className="px-4 py-2 text-right font-mono">
                {formatFils(d.expectedFils)}
              </td>
              <td className="text-ink-3 px-4 py-2 text-right font-mono">
                {d.retiredFils > 0 ? formatFils(d.retiredFils) : "—"}
              </td>
              <td className="text-rush-amber px-4 py-2 text-right font-mono font-bold">
                {formatFils(d.outstandingFils)}
              </td>
              <td
                className={`px-4 py-2 text-right ${
                  d.ageDays >= AGED_DAYS ? "text-rush-red font-semibold" : "text-ink-3"
                }`}
              >
                {d.ageDays}d
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {days.length > 5 && (
        <button
          onClick={() => setExpanded(!expanded)}
          className="text-navy border-line-2 w-full border-t px-4 py-2.5 text-xs font-semibold"
        >
          {expanded
            ? "Show fewer"
            : `Show all ${days.length} days`}
        </button>
      )}

      <p className="text-ink-3 border-line-2 border-t px-4 py-2.5 text-xs">
        A day is settled by the cash that arrived for it plus anything the
        provider kept out of what it owed. Recording a payout clears the oldest
        days first.
      </p>
    </Card>
  );
}

function Tile({
  label,
  value,
  color = "text-ink",
  strong = false,
}: {
  label: string;
  value: number;
  color?: string;
  strong?: boolean;
}) {
  return (
    <Card className={strong ? "border-navy/30" : ""}>
      <CardContent className="py-3">
        <div className="text-ink-3 text-xs">{label}</div>
        <div className={`mt-1 font-mono text-[15px] font-bold ${color}`}>
          {formatFils(value)}
        </div>
      </CardContent>
    </Card>
  );
}

type FormKind = "payout" | "commission" | null;

function Forms({
  channel,
  platform,
  payments,
}: {
  channel: LedgerChannel;
  platform: string | null;
  /** Already loaded, so the reference check needs no extra request. */
  payments: SettlementPayment[];
}) {
  const [open, setOpen] = useState<FormKind>(null);

  return (
    <div className="mb-6">
      <div className="mb-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={open === "payout" ? "primary" : "secondary"}
          onClick={() => setOpen((o) => (o === "payout" ? null : "payout"))}
        >
          <Plus size={15} className="mr-1" />
          Record payout
        </Button>
        <Button
          size="sm"
          variant={open === "commission" ? "primary" : "secondary"}
          onClick={() =>
            setOpen((o) => (o === "commission" ? null : "commission"))
          }
        >
          <Plus size={15} className="mr-1" />
          Record commission
        </Button>
      </div>

      {open === "payout" && (
        <PayoutForm
          channel={channel}
          platform={platform}
          payments={payments}
          onDone={() => setOpen(null)}
        />
      )}
      {open === "commission" && (
        <CommissionForm
          channel={channel}
          platform={platform}
          onDone={() => setOpen(null)}
        />
      )}
    </div>
  );
}

function PayoutForm({
  channel,
  platform,
  payments,
  onDone,
}: {
  channel: LedgerChannel;
  platform: string | null;
  payments: SettlementPayment[];
  onDone: () => void;
}) {
  const router = useRouter();
  // The shop's own date, not the server's UTC date.
  const [amount, setAmount] = useState("");
  const [receivedOn, setReceivedOn] = useState(todayInBahrain);
  const [reference, setReference] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per attempt, so a double-click records one payout.
  const [submitKey, setSubmitKey] = useState(newIdempotencyKey);
  const [unallocated, setUnallocated] = useState<number | null>(null);

  // Advisory only. Two payouts of 24.565 BHD were recorded on 2026-11-24 and
  // both were genuine, so nothing here matches on amount or date — only on a
  // reference the owner typed, and even then it warns rather than blocks.
  const trimmedRef = reference.trim();
  const sameReference = trimmedRef
    ? payments.filter((p) => p.reference === trimmedRef)
    : [];

  async function submit() {
    setError(null);
    setLoading(true);
    const res = await fetch("/api/money/settlement-payments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "payout",
        channel,
        platform: platform ?? undefined,
        amountBhd: Number(amount) || 0,
        receivedOn,
        reference: trimmedRef || undefined,
        idempotencyKey: submitKey,
      }),
    });
    setLoading(false);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    // A fresh key, so a genuinely separate payout of the same amount on the
    // same day records too.
    setSubmitKey(newIdempotencyKey());
    setReference("");

    // Money that matched no outstanding day. The payout is saved and the bank
    // credited either way — it did arrive — but the owner is told, because the
    // alternative is a figure that stops reconciling with no sign of when.
    if (typeof data.unallocatedFils === "number" && data.unallocatedFils > 0) {
      setUnallocated(data.unallocatedFils);
      router.refresh();
      return;
    }
    onDone();
    router.refresh();
  }

  if (unallocated !== null) {
    return (
      <Card>
        <CardContent>
          <p className="text-rush-amber text-sm font-bold">
            {formatFils(unallocated)} BHD of this payout matched no outstanding
            day.
          </p>
          <p className="text-ink-3 mt-2 text-sm">
            The payout is recorded and the bank credited — the money did arrive.
            But this channel had less outstanding than was paid, which usually
            means one of three things: a day&apos;s sales were never closed, so
            no accrual exists for them; this payout has already been entered;
            or the platform paid for days that have not happened yet. The
            unmatched amount is held here rather than spread over days it may
            not belong to.
          </p>
          <Button className="mt-3" onClick={() => { setUnallocated(null); onDone(); }}>
            Got it
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent>
        <p className="text-ink-3 mb-3 text-sm">
          The amount you received and the date it landed — not the days it was
          for. It posts to the bank, and clears the oldest days still owed.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
          <div>
            <Label htmlFor="payout-amount">Amount received (BHD)</Label>
            <Input
              id="payout-amount"
              type="number"
              min="0"
              step="0.001"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.000"
              className="font-mono"
            />
          </div>
          <div>
            <Label htmlFor="payout-date">Received on</Label>
            <Input
              id="payout-date"
              type="date"
              value={receivedOn}
              onChange={(e) => setReceivedOn(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="payout-ref">Bank reference</Label>
            <Input
              id="payout-ref"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="optional"
            />
          </div>
          <Button onClick={submit} disabled={loading}>
            {loading ? "Saving..." : "Save"}
          </Button>
        </div>

        {sameReference.length > 0 && (
          <div className="bg-bg text-ink-2 mt-3 rounded-xl px-4 py-2.5 text-sm">
            <strong className="text-ink">Already recorded?</strong>{" "}
            {sameReference.length === 1
              ? "One entry here"
              : `${sameReference.length} entries here`}{" "}
            already carries reference{" "}
            <span className="font-mono">{trimmedRef}</span>
            {": "}
            {sameReference
              .map((p) => `${formatFils(p.amountFils)} on ${p.receivedOn ?? "—"}`)
              .join(", ")}
            . Save anyway if this is a different payment — two payouts can
            genuinely share an amount and a date.
          </div>
        )}

        {error && (
          <div className="bg-rush-red-bg text-rush-red mt-3 rounded-xl px-4 py-2.5 text-sm">
            {error}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CommissionForm({
  channel,
  platform,
  onDone,
}: {
  channel: LedgerChannel;
  platform: string | null;
  onDone: () => void;
}) {
  const router = useRouter();
  // The shop's own date. `new Date().toISOString()` is UTC, so between
  // midnight and 03:00 Bahrain time it offered yesterday.
  const today = todayInBahrain();
  const kinds = FEE_KINDS_FOR_CHANNEL[channel];
  const [amount, setAmount] = useState("");
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [feeKind, setFeeKind] = useState<FeeKind>(kinds[0]);
  const [feeType, setFeeType] = useState("");
  const reducesProfit = feeReachesPl(channel, feeKind);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per attempt. No reference field: a commission entry is the owner's
  // own record of what the provider kept, not a payment the bank can reference.
  const [submitKey, setSubmitKey] = useState(newIdempotencyKey);

  async function submit() {
    setError(null);
    setLoading(true);
    const res = await fetch("/api/money/settlement-payments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "commission",
        channel,
        platform: platform ?? undefined,
        amountBhd: Number(amount) || 0,
        periodFrom: from,
        periodTo: to,
        feeKind,
        feeType: feeType.trim() || undefined,
        idempotencyKey: submitKey,
      }),
    });
    setLoading(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    setSubmitKey(newIdempotencyKey());
    onDone();
    router.refresh();
  }

  return (
    <Card>
      <CardContent>
        <p className="text-ink-3 mb-3 text-sm">
          A charge the provider kept or billed over a date range. It lowers
          what&apos;s still owed (money that never arrives) — no cash moves.
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="comm-amount">Commission (BHD)</Label>
            <Input
              id="comm-amount"
              type="number"
              min="0"
              step="0.001"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.000"
              className="font-mono"
            />
          </div>
          <div>
            <Label htmlFor="comm-kind">What kind of charge</Label>
            <select
              id="comm-kind"
              value={feeKind}
              onChange={(e) => setFeeKind(e.target.value as FeeKind)}
              className="border-line bg-card text-ink focus:border-navy h-10 w-full rounded-xl border px-3 text-sm outline-none"
            >
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {FEE_KIND_LABELS[k]}
                </option>
              ))}
            </select>
            <p className="text-ink-3 mt-1 text-xs">{FEE_KIND_HINTS[feeKind]}</p>
          </div>
          <div>
            <Label htmlFor="comm-from">From</Label>
            <Input
              id="comm-from"
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="comm-to">To</Label>
            <Input
              id="comm-to"
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>
        </div>
        <div className="mt-3">
          <Label htmlFor="comm-note">Their wording (optional)</Label>
          <Input
            id="comm-note"
            value={feeType}
            onChange={(e) => setFeeType(e.target.value)}
            placeholder="e.g. Talabat monthly service charge"
          />
        </div>

        {/* The one kind that is deliberately not deducted. Saying so here is
            the difference between a figure the owner trusts and one they
            re-add by hand. */}
        <p
          className={`mt-3 text-xs ${
            reducesProfit ? "text-ink-3" : "text-rush-amber"
          }`}
        >
          {reducesProfit
            ? "This will reduce profit for the days it covers."
            : "This will NOT reduce profit again — the commission on orders is already counted from your rates at end-of-day. Recording it here is for checking against their statement."}
        </p>

        <div className="mt-3 flex justify-end">
          <Button onClick={submit} disabled={loading}>
            {loading ? "Saving..." : "Save"}
          </Button>
        </div>
        {error && (
          <div className="bg-rush-red-bg text-rush-red mt-3 rounded-xl px-4 py-2.5 text-sm">
            {error}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function History({ payments }: { payments: SettlementPayment[] }) {
  const router = useRouter();
  const [deletingId, setDeletingId] = useState<string | null>(null);

  async function remove(id: string) {
    setDeletingId(id);
    await fetch(`/api/money/settlement-payments/${id}`, { method: "DELETE" });
    setDeletingId(null);
    router.refresh();
  }

  if (payments.length === 0) {
    return (
      <EmptyState message="No payouts or commission recorded yet for this channel." />
    );
  }

  return (
    <Card className="p-0">
      {payments.map((p, i) => (
        <div
          key={p.id}
          className={`flex items-center gap-4 px-5 py-4 ${
            i > 0 ? "border-line-2 border-t" : ""
          }`}
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {p.kind === "payout" ? (
                <Badge variant="green">Payout</Badge>
              ) : (
                <Badge variant="amber">Commission</Badge>
              )}
              {p.kind === "commission" && p.feeKind && (
                <Badge variant="default">{FEE_KIND_LABELS[p.feeKind]}</Badge>
              )}
              {p.kind === "commission" && p.feeType && (
                <span className="text-ink text-sm font-semibold">
                  {p.feeType}
                </span>
              )}
            </div>
            <div className="text-ink-3 mt-0.5 text-[13px]">
              {p.kind === "payout"
                ? `Received on ${p.receivedOn}`
                : `${p.periodFrom} → ${p.periodTo}`}
              {/* Shown so the "already recorded?" warning above can be
                  checked against what is actually in the list. */}
              {p.reference && (
                <>
                  {" · ref "}
                  <span className="font-mono">{p.reference}</span>
                </>
              )}
            </div>
          </div>
          <div
            className={`w-28 text-right font-mono text-sm font-bold ${
              p.kind === "payout" ? "text-rush-green" : "text-rush-red"
            }`}
          >
            {p.kind === "payout" ? "+" : "−"}
            {formatFils(p.amountFils)}
          </div>
          <button
            onClick={() => remove(p.id)}
            disabled={deletingId === p.id}
            className="text-ink-3 hover:text-rush-red"
            aria-label="Delete entry"
          >
            <Trash2 size={16} />
          </button>
        </div>
      ))}
    </Card>
  );
}
