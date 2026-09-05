"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { formatFils, bhdToFils } from "@/lib/calculations/currency";
import type { CogsAdjustment } from "@/services/cogs-adjustments";

interface CogsAdjustmentsPanelProps {
  adjustments: CogsAdjustment[];
  /** Defaults the date field into the period being viewed. */
  defaultDate: string;
}

/**
 * Add cost the system could not see — a late supplier invoice, a price
 * correction, stock used for something nobody recorded — to a period's COGS.
 *
 * These never touch stock or the usage ledger, so quantities and the loss
 * reports stay exactly as recorded. Each entry shows as its own line on the
 * report, and deleting it reverses it.
 */
export function CogsAdjustmentsPanel({
  adjustments,
  defaultDate,
}: CogsAdjustmentsPanelProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [amountBhd, setAmountBhd] = useState("");
  const [direction, setDirection] = useState<"increase" | "decrease">(
    "increase",
  );
  const [effectiveOn, setEffectiveOn] = useState(defaultDate);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const total = adjustments.reduce((s, a) => s + a.amountFils, 0);

  async function handleAdd() {
    setError(null);
    const magnitude = bhdToFils(Number(amountBhd) || 0);
    if (magnitude <= 0) {
      setError("Enter an amount greater than zero.");
      return;
    }
    if (!reason.trim()) {
      setError("Say what this adjustment is for.");
      return;
    }

    setLoading(true);
    const res = await fetch("/api/cogs-adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amountFils: direction === "increase" ? magnitude : -magnitude,
        effectiveOn,
        reason: reason.trim(),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    });

    if (!res.ok) {
      setError("Could not save the adjustment.");
      setLoading(false);
      return;
    }

    setAmountBhd("");
    setReason("");
    setNote("");
    setOpen(false);
    setLoading(false);
    router.refresh();
  }

  async function handleDelete(id: string) {
    setLoading(true);
    await fetch(`/api/cogs-adjustments/${id}`, { method: "DELETE" });
    setLoading(false);
    router.refresh();
  }

  return (
    <Card className="mt-5">
      <CardContent>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-ink text-base font-bold">COGS adjustments</h2>
            <p className="text-ink-3 mt-1 text-sm">
              Cost the system could not see — a late invoice, a price
              correction. Added to this period&rsquo;s COGS; stock is untouched.
            </p>
          </div>
          {!open && (
            <Button variant="ghost" onClick={() => setOpen(true)}>
              Add
            </Button>
          )}
        </div>

        {open && (
          <div className="border-line bg-bg mt-4 rounded-xl border p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="adj-amount">Amount (BHD)</Label>
                <input
                  id="adj-amount"
                  type="number"
                  step="0.001"
                  min="0"
                  value={amountBhd}
                  onChange={(e) => setAmountBhd(e.target.value)}
                  className="border-line-2 mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                />
              </div>
              <div>
                <Label htmlFor="adj-date">Applies to</Label>
                <input
                  id="adj-date"
                  type="date"
                  value={effectiveOn}
                  onChange={(e) => setEffectiveOn(e.target.value)}
                  className="border-line-2 mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="mt-3 flex gap-2">
              {(["increase", "decrease"] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDirection(d)}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm capitalize ${
                    direction === d
                      ? "border-ink bg-ink text-bg font-semibold"
                      : "border-line-2 text-ink-2"
                  }`}
                >
                  {d} COGS
                </button>
              ))}
            </div>

            <div className="mt-3">
              <Label htmlFor="adj-reason">Reason</Label>
              <input
                id="adj-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Late invoice from the milk supplier"
                className="border-line-2 mt-1 w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>

            <div className="mt-3">
              <Label htmlFor="adj-note">Note (optional)</Label>
              <input
                id="adj-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="border-line-2 mt-1 w-full rounded-lg border px-3 py-2 text-sm"
              />
            </div>

            {error && <p className="text-rush-red mt-3 text-[13px]">{error}</p>}

            <div className="mt-4 flex gap-2">
              <Button onClick={handleAdd} disabled={loading}>
                {loading ? "Saving..." : "Save adjustment"}
              </Button>
              <Button
                variant="ghost"
                onClick={() => setOpen(false)}
                disabled={loading}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}

        {adjustments.length > 0 && (
          <div className="mt-4 flex flex-col">
            {adjustments.map((a) => (
              <div
                key={a.id}
                className="border-line-2 flex items-center gap-3 border-b py-3 last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">{a.reason}</p>
                  <p className="text-ink-3 text-xs">
                    {a.effectiveOn}
                    {a.note ? ` — ${a.note}` : ""}
                  </p>
                </div>
                <span className="font-mono text-sm font-semibold">
                  {a.amountFils > 0 ? "+" : "−"}
                  {formatFils(Math.abs(a.amountFils))}
                </span>
                <button
                  type="button"
                  onClick={() => handleDelete(a.id)}
                  disabled={loading}
                  className="text-ink-3 hover:text-rush-red text-xs"
                >
                  Remove
                </button>
              </div>
            ))}
            <div className="border-line-2 flex items-center justify-between border-t pt-3 text-sm font-bold">
              <span>Total adjustment</span>
              <span className="font-mono">
                {total > 0 ? "+" : total < 0 ? "−" : ""}
                {formatFils(Math.abs(total))} BHD
              </span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
