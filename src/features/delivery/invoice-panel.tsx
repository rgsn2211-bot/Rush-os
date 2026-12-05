"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { DeliveryPlatform, } from "@/types/delivery";
import type { PlatformInvoice } from "@/types/money";
import { formatFils } from "@/lib/calculations/currency";
import { FEE_KIND_LABELS } from "@/lib/calculations/settlement-fees";
import { todayInBahrain, monthBoundsOf } from "@/lib/dates";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { EmptyState } from "@/components/ui/empty-state";
import { Plus, Trash2 } from "lucide-react";

/**
 * Platform statements, and what has been recorded against each.
 *
 * The question this answers had no answer before: Talabat billed 180.000 for
 * October, the owner has recorded 155.000 of charges — what is the other
 * 25.000? Without the statement there was nothing to check the charges against,
 * which is part of how Talabat came to retain up to 62.37% of gross while the
 * P&L saw only the configured percentage.
 *
 * Pending / partial / settled is worked out from the charges pointing at the
 * invoice. It is not stored: a stored status is a second copy of a sum, and one
 * that disagrees with its own lines is worse than none.
 */
export function InvoicePanel({
  platforms,
  invoices,
}: {
  platforms: DeliveryPlatform[];
  invoices: PlatformInvoice[];
}) {
  const [adding, setAdding] = useState(false);
  const delivery = invoices.filter((i) => i.channel === "delivery");

  return (
    <Card className="mt-5">
      <CardContent>
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-ink text-base font-bold">Platform invoices</h2>
            <p className="text-ink-3 mt-1 text-sm">
              What a platform says it charged for a period, against what you
              have recorded.
            </p>
          </div>
          {!adding && (
            <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
              <Plus size={15} className="mr-1" />
              Record an invoice
            </Button>
          )}
        </div>

        {adding && (
          <AddInvoice platforms={platforms} onDone={() => setAdding(false)} />
        )}

        {delivery.length === 0 ? (
          !adding && (
            <EmptyState message="No invoices recorded. Add one when a platform sends its statement." />
          )
        ) : (
          <div className="mt-3 flex flex-col gap-2">
            {delivery.map((inv) => (
              <InvoiceRow key={inv.id} invoice={inv} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function InvoiceRow({ invoice }: { invoice: PlatformInvoice }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setError(null);
    setBusy(true);
    const res = await fetch(`/api/money/invoices?id=${invoice.id}`, {
      method: "DELETE",
    });
    setBusy(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to delete");
      return;
    }
    router.refresh();
  }

  const badge =
    invoice.status === "settled"
      ? { variant: "green" as const, label: "Accounted for" }
      : invoice.status === "partial"
        ? { variant: "amber" as const, label: "Part recorded" }
        : { variant: "red" as const, label: "Nothing recorded" };

  return (
    <div className="border-line rounded-xl border px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-sm font-bold">
            {invoice.platform ?? "Delivery"}
            <span className="text-ink-3 font-mono text-xs font-normal">
              {invoice.periodFrom} → {invoice.periodTo}
            </span>
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </div>
          <div className="text-ink-3 mt-0.5 text-xs">
            Billed{" "}
            <span className="font-mono">{formatFils(invoice.totalFils)}</span> ·
            recorded{" "}
            <span className="font-mono">{formatFils(invoice.recordedFils)}</span>
            {invoice.outstandingFils !== 0 && (
              <>
                {" "}
                ·{" "}
                <span
                  className={
                    invoice.outstandingFils > 0
                      ? "text-rush-amber font-mono font-semibold"
                      : "text-rush-red font-mono font-semibold"
                  }
                >
                  {invoice.outstandingFils > 0
                    ? `${formatFils(invoice.outstandingFils)} unaccounted`
                    : `${formatFils(-invoice.outstandingFils)} more than billed`}
                </span>
              </>
            )}
            {invoice.reference && ` · ${invoice.reference}`}
          </div>
        </div>
        {invoice.entries.length > 0 && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="text-navy text-xs font-semibold hover:underline"
          >
            {open ? "Hide" : `${invoice.entries.length} charge${invoice.entries.length === 1 ? "" : "s"}`}
          </button>
        )}
        <button
          type="button"
          onClick={remove}
          disabled={busy}
          className="text-ink-3 hover:text-rush-red p-1"
          aria-label="Delete this invoice"
        >
          <Trash2 size={14} />
        </button>
      </div>

      {open && (
        <div className="border-line-2 mt-3 border-t pt-2">
          {invoice.entries.map((e) => (
            <div
              key={e.id}
              className="flex items-center justify-between py-1 text-xs"
            >
              <span className="text-ink-2">
                {e.feeKind ? FEE_KIND_LABELS[e.feeKind] : "Payout"}
                {e.feeType && ` — ${e.feeType}`}
              </span>
              <span className="font-mono">{formatFils(e.amountFils)}</span>
            </div>
          ))}
        </div>
      )}

      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-2 rounded-lg px-3 py-2 text-xs">
          {error}
        </div>
      )}
      {invoice.note && (
        <p className="text-ink-3 mt-2 text-xs">{invoice.note}</p>
      )}
    </div>
  );
}

function AddInvoice({
  platforms,
  onDone,
}: {
  platforms: DeliveryPlatform[];
  onDone: () => void;
}) {
  const router = useRouter();
  const month = monthBoundsOf(todayInBahrain());
  const [platform, setPlatform] = useState(platforms[0]?.name ?? "");
  const [from, setFrom] = useState(month.fromInclusive);
  const [to, setTo] = useState(month.toInclusive);
  const [total, setTotal] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!(Number(total) > 0)) {
      setError("Enter the invoice total.");
      return;
    }
    setSaving(true);
    const chosen = platforms.find((p) => p.name === platform);
    const res = await fetch("/api/money/invoices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "delivery",
        platform,
        platformId: chosen?.id,
        periodFrom: from,
        periodTo: to,
        totalBhd: Number(total),
        reference: reference.trim() || undefined,
        note: note.trim() || undefined,
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    onDone();
    router.refresh();
  }

  return (
    <div className="border-line bg-bg rounded-xl border p-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <Label htmlFor="inv-platform">Platform</Label>
          <Select
            id="inv-platform"
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
          >
            {platforms.map((p) => (
              <option key={p.id} value={p.name}>
                {p.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="inv-from">Period from</Label>
          <Input
            id="inv-from"
            type="date"
            value={from}
            max={to}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="inv-to">Period to</Label>
          <Input
            id="inv-to"
            type="date"
            value={to}
            min={from}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="inv-total">Total billed (BHD)</Label>
          <Input
            id="inv-total"
            type="number"
            min="0"
            step="0.001"
            value={total}
            onChange={(e) => setTotal(e.target.value)}
            placeholder="0.000"
            className="font-mono"
          />
        </div>
        <div>
          <Label htmlFor="inv-ref">Their invoice number</Label>
          <Input
            id="inv-ref"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            placeholder="optional"
          />
        </div>
        <div>
          <Label htmlFor="inv-note">Note</Label>
          <Input
            id="inv-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="optional"
          />
        </div>
      </div>
      <p className="text-ink-3 mt-2 text-xs">
        Recording the statement does not post any charge. Enter the charges on
        it in the Settlement tab, where each one says what kind it is — that is
        what decides whether it reduces profit.
      </p>
      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-3 rounded-xl px-4 py-2.5 text-sm">
          {error}
        </div>
      )}
      <div className="mt-3 flex gap-2">
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? "Saving..." : "Save invoice"}
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
