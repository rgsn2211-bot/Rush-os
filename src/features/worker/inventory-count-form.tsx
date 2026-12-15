"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { InventoryItemOps, InventoryCount } from "@/types/inventory";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { stockToBaseQty } from "@/lib/calculations/costing";
import { countSanityWarning } from "@/lib/calculations/count-sanity";
import { ClipboardList, Trash2, AlertTriangle, X } from "lucide-react";
import { firstValidationMessage } from "@/lib/validation-message";
import { bahrainInstant, nowTimeInBahrain } from "@/lib/dates";

interface Props {
  items: InventoryItemOps[];
  ownCounts: InventoryCount[];
  /** Today in Bahrain — the default business date for this count. */
  today: string;
}

function num(n: number): string {
  return (Math.round(n * 1000) / 1000).toLocaleString();
}

/**
 * What unit this item is counted in, and what that unit is made of.
 *
 * Always shown, never replaced. The caption used to be swapped for the
 * conversion as soon as the worker typed, so the one piece of information they
 * needed while typing — which unit the box wants — disappeared exactly then;
 * and for the 25 items where stock and base units are the same it said nothing
 * at all. Both are how a bottle count ends up holding millilitres.
 */
function unitCaption(item: InventoryItemOps): string {
  const parts = [`Counted in ${item.stockUnit}`];
  if (item.basePerStock !== 1) {
    parts.push(`1 ${item.stockUnit} = ${num(item.basePerStock)} ${item.baseUnit}`);
  }
  // The pack it is bought in, when that is a third unit worth knowing.
  if (item.unitsPerPurchase > 1 && item.purchaseUnit !== item.stockUnit) {
    parts.push(
      `1 ${item.purchaseUnit} = ${num(item.unitsPerPurchase)} ${item.stockUnit}`,
    );
  }
  return parts.join(" · ");
}

/**
 * "3 bags = 300 pc" — the same reassurance the receive-stock form gives, so a
 * quantity typed in the wrong unit is caught before it is submitted. Returns
 * null when there is nothing to add (blank input, or the stock unit and base
 * unit are the same thing).
 */
function conversionHint(
  raw: string | undefined,
  item: InventoryItemOps,
): string | null {
  if (item.basePerStock === 1) return null;

  const qty = Number(raw);
  if (raw === undefined || raw.trim() === "" || !Number.isFinite(qty)) {
    return null;
  }

  const baseQty = stockToBaseQty(qty, item.basePerStock);
  return `${num(qty)} ${item.stockUnit} = ${num(baseQty)} ${item.baseUnit}`;
}

/**
 * The question to put to the worker when a number looks the wrong size.
 *
 * Deliberately a question, never a block, and it carries no expected figure —
 * counting stays blind. See `count-sanity.ts` for why a ratio is safe to show.
 */
function sanityMessage(
  raw: string | undefined,
  item: InventoryItemOps,
): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  const warning = countSanityWarning({
    countedStockQty: Number(raw),
    expectedBaseQty: item.stockBaseQty,
    basePerStock: item.basePerStock,
  });
  if (!warning) return null;

  const tail =
    item.basePerStock !== 1
      ? ` Is this ${item.stockUnit}, or ${item.baseUnit}?`
      : " Worth a second look.";
  return warning.factor === null
    ? `That would be ${num(warning.impliedBaseQty)} ${item.baseUnit}.${tail}`
    : `That is about ${num(warning.factor)}× what we expect.${tail}`;
}

export function InventoryCountForm({
  items,
  ownCounts: initial,
  today,
}: Props) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // itemId -> raw input string. Blank = not counted (skipped); "0" = counted empty.
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState("");
  const [effectiveOn, setEffectiveOn] = useState(today);
  /*
   * When the shelves were actually counted, prefilled with the shop's clock.
   *
   * One box, and no extra taps on a normal submit. It exists because a
   * delivery dated on this same day cannot otherwise be placed before or after
   * the count, and the owner was being asked to remember which, weeks later.
   */
  const [countedAtTime, setCountedAtTime] = useState(nowTimeInBahrain());
  const [ownCounts, setOwnCounts] = useState<InventoryCount[]>(initial);
  const [confirmingPartial, setConfirmingPartial] = useState(false);

  // Group items by category for an easier shelf walk.
  const groups = useMemo(() => {
    const map = new Map<string, InventoryItemOps[]>();
    for (const item of items) {
      const key = item.category?.trim() || "Uncategorized";
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [items]);

  const countedCount = Object.values(counts).filter(
    (v) => v.trim() !== "",
  ).length;

  /**
   * The items left blank.
   *
   * A partial count is deliberate and supported — a blank writes no line and
   * adjusts nothing, which is the right answer for a shelf nobody looked at.
   * What was missing was the worker being told: 14 skipped items looked
   * exactly like a finished count, and the owner then approved it as one.
   */
  const skipped = useMemo(
    () => items.filter((i) => (counts[i.id] ?? "").trim() === ""),
    [items, counts],
  );

  function setCount(itemId: string, value: string) {
    setCounts((prev) => ({ ...prev, [itemId]: value }));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (countedCount === 0) {
      setError("Enter a counted quantity for at least one item.");
      return;
    }

    // Always ask, every time there are blanks — never block. The worker can
    // read the list and go back, or confirm a partial count on purpose.
    if (skipped.length > 0) {
      setConfirmingPartial(true);
      return;
    }
    void send();
  }

  /** Submit what has been counted. The only path that writes anything. */
  async function send() {
    setConfirmingPartial(false);
    setError(null);

    const payloadItems = Object.entries(counts)
      .filter(([, v]) => v.trim() !== "")
      .map(([inventoryItemId, v]) => ({
        inventoryItemId,
        countedStockQty: Number(v),
      }));

    if (payloadItems.length === 0) {
      setError("Enter a counted quantity for at least one item.");
      return;
    }
    if (payloadItems.some((i) => !Number.isFinite(i.countedStockQty) || i.countedStockQty < 0)) {
      setError("Counted quantities must be zero or more.");
      return;
    }

    setLoading(true);

    const res = await fetch("/api/worker/inventory-count", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        notes: notes.trim() || undefined,
        effectiveOn,
        // Cleared box means no moment recorded, which is honest; a fabricated
        // one would not be.
        effectiveAt: bahrainInstant(effectiveOn, countedAtTime) ?? undefined,
        items: payloadItems,
      }),
    });

    if (!res.ok) {
      let message = "Failed to submit";
      try {
        const data = await res.json();
        message = firstValidationMessage(data.error, message);
      } catch {
        // no JSON body
      }
      setError(message);
      setLoading(false);
      return;
    }

    const newCount = await res.json();
    setOwnCounts([newCount, ...ownCounts]);
    setCounts({});
    setNotes("");
    setEffectiveOn(today);
    setCountedAtTime(nowTimeInBahrain());
    setLoading(false);
    router.refresh();
  }

  async function handleDelete(id: string) {
    setDeletingId(id);
    const res = await fetch(`/api/worker/inventory-count/${id}`, {
      method: "DELETE",
    });
    if (res.ok) {
      setOwnCounts(ownCounts.filter((c) => c.id !== id));
    }
    setDeletingId(null);
    router.refresh();
  }

  return (
    <div className="pb-28">
      <form onSubmit={handleSubmit}>
        {groups.map(([category, groupItems]) => (
          <Card key={category} className="mb-4">
            <CardHeader>
              <div className="text-ink text-sm font-bold tracking-wide uppercase">
                {category}
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {groupItems.map((item, i) => {
                const hint = conversionHint(counts[item.id], item);
                const warning = sanityMessage(counts[item.id], item);
                return (
                  <div
                    key={item.id}
                    className={`px-5 py-3 ${
                      i > 0 ? "border-line-2 border-t" : ""
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-semibold">{item.name}</div>
                        {/* The unit stays put while they type. */}
                        <div className="text-ink-3 text-xs">
                          {unitCaption(item)}
                        </div>
                        {hint && (
                          <div className="text-ink-2 mt-0.5 text-xs font-medium">
                            {hint}
                          </div>
                        )}
                      </div>
                      <Input
                        type="number"
                        min="0"
                        step="any"
                        inputMode="decimal"
                        value={counts[item.id] ?? ""}
                        onChange={(e) => setCount(item.id, e.target.value)}
                        placeholder="—"
                        className={`w-24 text-right font-mono ${
                          warning ? "border-amber-400 bg-amber-50" : ""
                        }`}
                        aria-label={`Counted ${item.name} in ${item.stockUnit}`}
                        aria-describedby={
                          warning ? `warn-${item.id}` : undefined
                        }
                      />
                      {/* Always beside the box, so the unit is never a guess. */}
                      <span className="text-ink-2 w-10 shrink-0 text-xs font-semibold">
                        {item.stockUnit}
                      </span>
                    </div>
                    {warning && (
                      <div
                        id={`warn-${item.id}`}
                        className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900"
                      >
                        <AlertTriangle
                          size={14}
                          className="mt-px shrink-0 text-amber-600"
                        />
                        <span>
                          {warning} You can still submit it if it is right.
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        ))}

        <Card className="mb-4">
          <CardContent>
            <div className="flex flex-wrap gap-3">
              <div>
                <Label htmlFor="effectiveOn">Apply losses to</Label>
                <Input
                  id="effectiveOn"
                  type="date"
                  value={effectiveOn}
                  onChange={(e) => setEffectiveOn(e.target.value)}
                  className="max-w-[200px] font-mono"
                />
              </div>
              <div>
                <Label htmlFor="countedAtTime">Counted at</Label>
                <Input
                  id="countedAtTime"
                  type="time"
                  value={countedAtTime}
                  onChange={(e) => setCountedAtTime(e.target.value)}
                  className="max-w-[140px] font-mono"
                />
              </div>
            </div>
            <p className="text-ink-3 mt-2 text-xs">
              Leave as today unless you are counting for a month that has
              already finished — then pick a date in that month so the loss is
              reported there. The time lets a delivery that arrived the same
              day be placed before or after your count.
            </p>
            <p className="text-ink-3 mt-2 text-xs">
              Counts reconcile exactly only against end-of-day quantities. Sales
              arrive from the POS as a daily total per item, so a count taken
              mid-trading cannot be matched against the part of the day already
              sold — the time does not change that.
            </p>

            <div className="mt-4">
              <Label htmlFor="notes">Notes (optional)</Label>
              <Input
                id="notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Anything the owner should know..."
              />
            </div>
          </CardContent>
        </Card>

        {error && (
          <div className="bg-rush-red-bg text-rush-red mb-4 rounded-xl px-4 py-3 text-sm">
            {error}
          </div>
        )}

        <div className="fixed bottom-0 left-0 right-0 border-t border-gray-200 bg-white/95 px-[22px] py-4 backdrop-blur-sm">
          <div className="mx-auto max-w-[540px]">
            <div className="mb-2 flex items-center justify-between text-xs font-semibold">
              <span className="text-ink-2">
                {countedCount} of {items.length} counted
              </span>
              {skipped.length > 0 && (
                <span className="text-ink-3">
                  {skipped.length} still blank
                </span>
              )}
            </div>
            <Button type="submit" full size="lg" disabled={loading}>
              {loading
                ? "Submitting..."
                : `Submit Count${countedCount > 0 ? ` (${countedCount})` : ""}`}
            </Button>
          </div>
        </div>
      </form>

      {confirmingPartial && (
        <div className="fixed inset-0 z-50">
          <div
            className="absolute inset-0 bg-black/40"
            onClick={() => setConfirmingPartial(false)}
          />
          <div className="animate-in slide-in-from-bottom absolute bottom-0 left-0 right-0 rounded-t-2xl bg-white shadow-lg">
            <div className="flex items-start justify-between gap-3 border-b border-gray-100 px-5 py-4">
              <div className="min-w-0">
                <div className="text-base font-bold">
                  You counted {countedCount} of {items.length} items
                </div>
                <p className="text-ink-2 mt-1 text-sm">
                  {skipped.length} {skipped.length === 1 ? "item" : "items"}{" "}
                  {skipped.length === 1 ? "was" : "were"} left blank. Blank is
                  not the same as zero: nothing will be adjusted for{" "}
                  {skipped.length === 1 ? "it" : "them"}. If a shelf is empty,
                  go back and type{" "}
                  <span className="font-mono font-semibold">0</span>.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setConfirmingPartial(false)}
                className="text-ink-3 shrink-0 rounded-lg p-1"
                aria-label="Close"
              >
                <X size={20} />
              </button>
            </div>

            <div className="max-h-[42vh] overflow-y-auto px-5 py-3">
              <div className="text-ink-3 mb-2 text-[11px] font-bold tracking-wider uppercase">
                Not counted
              </div>
              {skipped.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-3 border-b border-gray-100 py-2 text-sm last:border-0"
                >
                  <span className="min-w-0 truncate">{item.name}</span>
                  <span className="text-ink-3 shrink-0 text-xs">
                    {item.category?.trim() || "Uncategorized"}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-2 border-t border-gray-100 px-5 py-4 pb-8">
              <Button
                variant="secondary"
                full
                size="lg"
                onClick={() => setConfirmingPartial(false)}
              >
                Continue counting
              </Button>
              <Button full size="lg" onClick={send} disabled={loading}>
                {loading
                  ? "Submitting..."
                  : "Confirm and submit partial count"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {ownCounts.length > 0 && (
        <Card className="mt-6">
          <CardHeader>
            <div className="flex items-center gap-2 text-base font-bold">
              <ClipboardList size={18} className="text-navy" />
              Your Recent Counts ({ownCounts.length})
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {ownCounts.map((c, i) => (
              <div
                key={c.id}
                className={`flex items-center gap-3 px-5 py-3 ${
                  i > 0 ? "border-line-2 border-t" : ""
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold">
                    {new Date(c.countedAt).toLocaleDateString()}{" "}
                    {new Date(c.countedAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </div>
                  {c.notes && (
                    <div className="text-ink-3 truncate text-xs">{c.notes}</div>
                  )}
                </div>
                {c.status === "needs_review" ? (
                  <>
                    <Badge variant="amber">Pending</Badge>
                    <button
                      type="button"
                      onClick={() => handleDelete(c.id)}
                      disabled={deletingId === c.id}
                      className="text-ink-3 hover:text-rush-red shrink-0 rounded-lg p-2 transition-colors"
                      aria-label="Delete pending count"
                    >
                      <Trash2 size={16} />
                    </button>
                  </>
                ) : (
                  <Badge variant="green">Approved</Badge>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
