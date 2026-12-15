"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  InventoryCountWithItems,
  InventoryItem,
} from "@/types/inventory";
import type { CountPreview } from "@/services/inventory-count";
import { formatFils } from "@/lib/calculations/currency";
import { bahrainInstant, bahrainTimeOf } from "@/lib/dates";
import { stockToBaseQty } from "@/lib/calculations/costing";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import Link from "next/link";
import {
  Check,
  X,
  Trash2,
  Undo2,
  Pencil,
  EyeOff,
  RefreshCw,
  AlertTriangle,
} from "lucide-react";

interface Props {
  count: InventoryCountWithItems;
  /** Every live item, so the owner can add one the worker missed. */
  items: InventoryItem[];
  /**
   * What approving would book, computed server-side before the owner decides.
   * Null once the count is approved — then the page shows what WAS booked.
   */
  preview: CountPreview | null;
}

/** One row of the variance table, from either the preview or the booked lines. */
interface DisplayRow {
  key: string;
  inventoryItemId: string;
  itemName: string;
  stockUnit: string;
  basePerStock: number;
  expectedBaseQty: number;
  countedBaseQty: number;
  varianceBaseQty: number;
  valueFils: number | null;
  excluded: boolean;
  excludedKeptStock: boolean;
}

/** A base-unit quantity shown in stock units (trailing zeros trimmed). */
function toStock(baseQty: number, basePerStock: number): number {
  return baseQty / (basePerStock || 1);
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * How each same-day ordering answer was arrived at, in the owner's words.
 *
 * The three are different degrees of confidence, and showing an assumption as
 * though it were a judgement is how the owner ended up being asked to remember
 * a delivery time weeks after the fact.
 */
const ORDER_SOURCE_LABEL: Record<string, string> = {
  saved: "Saved by you",
  derived: "Worked out from the recorded times",
  default: "Assumed on the shelf — no times recorded",
};

/** One row of the edit form. Quantities are entered in the item's stock unit. */
interface EditLine {
  inventoryItemId: string;
  name: string;
  stockUnit: string;
  baseUnit: string;
  basePerStock: number;
  /** Raw input string so a half-typed number does not fight the user. */
  countedStockQty: string;
}

export function InventoryCountDetail({ count, items, preview }: Props) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  // The preview the owner is looking at. It starts as the server's and is
  // recomputed whenever they change the one input that is a judgement rather
  // than a fact: which same-day deliveries arrived after the shelf was counted.
  const [live, setLive] = useState<CountPreview | null>(preview);
  /*
   * Which same-day deliveries are currently treated as having arrived AFTER
   * the shelf was counted.
   *
   * Seeded from the server's resolution rather than from an empty list: by the
   * time this page loads the order may already be settled by a saved answer or
   * by times recorded on both sides, and a box showing "on the shelf" while
   * the figures beside it say otherwise is worse than no box at all.
   */
  const [receivedAfter, setReceivedAfter] = useState<string[]>(() =>
    (preview?.sameDayReceipts ?? [])
      .filter((r) => r.arrivedAfter)
      .map((r) => r.purchaseId),
  );
  /*
   * Whether the owner has actually touched the panel.
   *
   * Only then does the answer travel with the approval and get saved. Leaving
   * the panel alone must not record a judgement: an order DERIVED from
   * recorded times has to stay derived, or correcting one of those times later
   * would be silently outranked by a decision nobody made.
   */
  const [answeredOrder, setAnsweredOrder] = useState(false);
  /** Saved answers the owner is withdrawing, so the recorded times decide. */
  const [forgetOrder, setForgetOrder] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const isPending = count.status === "needs_review";
  const isApproved = count.status === "approved";
  const canEdit = isPending || isApproved;

  // An approved count gets a trailing per-line actions column.
  const gridCols = isApproved
    ? "grid-cols-[1.6fr_1fr_1fr_1fr_1fr_auto]"
    : "grid-cols-[1.6fr_1fr_1fr_1fr_1fr]";

  const itemById = useMemo(
    () => new Map(items.map((i) => [i.id, i])),
    [items],
  );

  const [lines, setLines] = useState<EditLine[]>([]);
  const [effectiveOn, setEffectiveOn] = useState(count.effectiveOn ?? "");
  /*
   * When the shelf was actually counted, as `HH:MM`, or blank for a count
   * whose moment was never recorded.
   *
   * Deliberately NOT prefilled with the current time, unlike the worker's
   * form: this box is opened weeks later to fix something else, and a helpful
   * default would turn "nobody wrote the time down" into "counted at 14:06 on
   * the day I edited it" — exactly the fabrication this whole change exists to
   * avoid.
   */
  const [countedAtTime, setCountedAtTime] = useState(
    bahrainTimeOf(count.effectiveAt),
  );
  const [addItemId, setAddItemId] = useState("");

  function startEditing() {
    setLines(
      count.items.map((line) => {
        const item = itemById.get(line.inventoryItemId);
        return {
          inventoryItemId: line.inventoryItemId,
          name: line.itemName ?? item?.name ?? "Item",
          stockUnit: line.stockUnit ?? item?.stockUnit ?? "",
          baseUnit: item?.baseUnit ?? "",
          basePerStock: line.basePerStock || 1,
          countedStockQty: String(
            toStock(line.countedBaseQty, line.basePerStock),
          ),
        };
      }),
    );
    setEffectiveOn(count.effectiveOn ?? "");
    setCountedAtTime(bahrainTimeOf(count.effectiveAt));
    setError(null);
    setEditing(true);
  }

  function updateLine(itemId: string, value: string) {
    setLines((prev) =>
      prev.map((l) =>
        l.inventoryItemId === itemId ? { ...l, countedStockQty: value } : l,
      ),
    );
  }

  function removeLine(itemId: string) {
    setLines((prev) => prev.filter((l) => l.inventoryItemId !== itemId));
  }

  function addLine(itemId: string) {
    setAddItemId("");
    if (!itemId) return;
    const item = itemById.get(itemId);
    if (!item || lines.some((l) => l.inventoryItemId === itemId)) return;

    setLines((prev) => [
      ...prev,
      {
        inventoryItemId: item.id,
        name: item.name,
        stockUnit: item.stockUnit,
        baseUnit: item.baseUnit,
        basePerStock: item.basePerStock,
        countedStockQty: "",
      },
    ]);
  }

  const availableToAdd = items.filter(
    (i) => !lines.some((l) => l.inventoryItemId === i.id),
  );

  async function handleSave() {
    setError(null);

    const payloadItems = lines
      .filter((l) => l.countedStockQty.trim() !== "")
      .map((l) => ({
        inventoryItemId: l.inventoryItemId,
        countedStockQty: Number(l.countedStockQty),
      }));

    if (payloadItems.length === 0) {
      setError("A count needs at least one item with a quantity.");
      return;
    }
    if (
      payloadItems.some(
        (i) => !Number.isFinite(i.countedStockQty) || i.countedStockQty < 0,
      )
    ) {
      setError("Counted quantities must be zero or more.");
      return;
    }

    setLoading(true);

    const res = await fetch(`/api/inventory-count/${count.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: payloadItems,
        ...(effectiveOn ? { effectiveOn } : {}),
        /*
         * Three distinct intentions, and the API reads all three:
         *   a time typed  -> record it;
         *   box cleared on a count that HAD one -> erase it (null);
         *   box blank on one that never had one -> say nothing, so correcting
         *     a quantity leaves the unknown moment unknown.
         */
        ...(countedAtTime && (effectiveOn || count.effectiveOn)
          ? {
              effectiveAt: bahrainInstant(
                // Blanking the date while leaving a time typed must not be
                // read as clearing the time: the count keeps the date it has,
                // so the moment is still built against that day.
                effectiveOn || count.effectiveOn!,
                countedAtTime,
              ),
            }
          : count.effectiveAt
            ? { effectiveAt: null }
            : {}),
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(
        typeof data.error === "string" ? data.error : "Could not save changes",
      );
      setLoading(false);
      return;
    }

    setEditing(false);
    setLoading(false);
    router.refresh();
  }

  /**
   * Per-line control on an approved count: take one item out of the reports
   * (optionally putting its stock back) or restore it, leaving every other
   * line's reconciliation untouched.
   */
  async function lineAction(
    inventoryItemId: string,
    action: "exclude_keep_stock" | "exclude_revert_stock" | "restore",
  ) {
    if (
      action === "exclude_keep_stock" &&
      !window.confirm(
        "Drop this item from the reports? The stock stays exactly where this count put it — only its difference stops counting as a loss or gain.",
      )
    ) {
      return;
    }
    if (
      action === "exclude_revert_stock" &&
      !window.confirm(
        "Undo this item? Its stock and value go back to what they were before this count, and its difference leaves the reports.",
      )
    ) {
      return;
    }

    setLoading(true);
    setError(null);

    const res = await fetch(`/api/inventory-count/${count.id}/line`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inventoryItemId, action }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Action failed");
      setLoading(false);
      return;
    }

    setLoading(false);
    router.refresh();
  }

  /**
   * Recompute the preview with the owner's same-day answers.
   *
   * Read-only: the same figures the approval will book, from the same service
   * function, with nothing written.
   */
  async function refreshPreview(
    ids: string[],
    answered = answeredOrder,
    forget: string[] = forgetOrder,
  ) {
    setRefreshing(true);
    setError(null);

    /*
     * An empty `receivedAfterCount` is sent as an empty parameter rather than
     * omitted: "I say none of them arrived after" and "I am not answering" are
     * different inputs, and omitting it would make unticking the last box fall
     * back to the saved answer the owner just contradicted.
     */
    const params = new URLSearchParams();
    if (answered) params.set("receivedAfterCount", ids.join(","));
    if (forget.length > 0) params.set("forgetSavedOrderFor", forget.join(","));
    const qs = params.size > 0 ? `?${params}` : "";
    const res = await fetch(`/api/inventory-count/${count.id}/preview${qs}`);

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(
        typeof data.error === "string"
          ? data.error
          : "Could not work out the figures",
      );
      setRefreshing(false);
      return;
    }

    setLive((await res.json()) as CountPreview);
    setRefreshing(false);
  }

  function toggleReceivedAfter(purchaseId: string) {
    const next = receivedAfter.includes(purchaseId)
      ? receivedAfter.filter((id) => id !== purchaseId)
      : [...receivedAfter, purchaseId];
    setReceivedAfter(next);
    setAnsweredOrder(true);
    void refreshPreview(next, true);
  }

  /**
   * Withdraw a saved answer so the recorded times decide instead.
   *
   * A saved answer outranks the times on purpose — it is what the owner
   * decided about two specific events — which is right until a real arrival
   * time exists, at which point the judgement it replaced is no longer the
   * best evidence there is. The preview is recomputed as though the answer
   * were already gone, so the figures shown are the ones that will be booked.
   */
  function toggleForget(purchaseId: string) {
    const next = forgetOrder.includes(purchaseId)
      ? forgetOrder.filter((id) => id !== purchaseId)
      : [...forgetOrder, purchaseId];
    setForgetOrder(next);
    // A withdrawn answer that is still being asserted by this page's own
    // checkbox would be written straight back. Drop it from the answer too.
    const stillAnswered = receivedAfter.filter((id) => !next.includes(id));
    setReceivedAfter(stillAnswered);
    void refreshPreview(stillAnswered, answeredOrder, next);
  }

  async function handleReview(
    action: "approve" | "reject" | "void" | "rerun",
  ) {
    setLoading(true);
    setError(null);

    const res = await fetch(`/api/inventory-count/${count.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        // Both only matter for an approval, and the service ignores them
        // otherwise. The fingerprint is what makes a stale page refuse.
        ...(answeredOrder ? { receivedAfterCount: receivedAfter } : {}),
        ...(forgetOrder.length > 0
          ? { forgetSavedOrderFor: forgetOrder }
          : {}),
        ...(live ? { fingerprint: live.fingerprint } : {}),
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Action failed");
      setLoading(false);
      // 409 means the figures moved under the owner. Pull the new ones so the
      // page shows what approving would book NOW rather than leaving them stuck.
      if (res.status === 409) void refreshPreview(receivedAfter);
      return;
    }

    router.push("/owner/inventory-count");
    router.refresh();
  }

  /**
   * Measure this count again against the books as they now stand, keeping
   * every counted number.
   *
   * The remedy for a pending delivery or waste entry the count was measured
   * against that has since been rejected, re-sized or re-dated. The change
   * itself offers this at the time; it lives here as well so it is always
   * reachable — a browser closed half way through must not leave the stock
   * wrong with nowhere to put it right.
   */
  async function handleRerun() {
    if (
      !window.confirm(
        "Measure this count again against the current books? Every counted " +
          "number stays as the worker submitted it; only the position it is " +
          "compared against is brought up to date, and stock follows.",
      )
    ) {
      return;
    }
    await handleReview("rerun");
  }

  async function handleVoid() {
    if (
      !window.confirm(
        "Void this count and revert the stock? Every item goes back to the quantity and value it had before the count was approved.",
      )
    ) {
      return;
    }
    await handleReview("void");
  }

  async function handleDelete() {
    if (
      !window.confirm(
        "Take this count out of the reports? The stock KEEPS the adjustment the count made, and the record is kept so you can still see what was counted — it just stops counting as a loss or gain.",
      )
    ) {
      return;
    }
    setLoading(true);
    setError(null);

    const res = await fetch(`/api/inventory-count/${count.id}`, {
      method: "DELETE",
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Delete failed");
      setLoading(false);
      return;
    }

    router.push("/owner/inventory-count");
    router.refresh();
  }

  function varianceCell(row: DisplayRow) {
    const v = round(toStock(row.varianceBaseQty, row.basePerStock));
    if (v === 0) return <span className="text-ink-3">0</span>;
    const cls = v < 0 ? "text-rush-red" : "text-emerald-600";
    return (
      <span className={`font-semibold ${cls}`}>
        {v > 0 ? "+" : "−"}
        {Math.abs(v)} {row.stockUnit}
      </span>
    );
  }

  function moneyCell(valueFils: number | null) {
    if (valueFils === null) return <span className="text-ink-3">—</span>;
    if (valueFils === 0) return <span className="text-ink-3">0.000</span>;
    const cls = valueFils < 0 ? "text-rush-red" : "text-emerald-600";
    return (
      <span className={`font-semibold ${cls}`}>
        {valueFils > 0 ? "+" : "−"}
        {formatFils(Math.abs(valueFils))}
      </span>
    );
  }

  /**
   * The rows to show.
   *
   * While a count is pending these come from the PREVIEW, not from the stored
   * lines: the stored `expected` is the on-hand at the moment the worker typed,
   * whereas the approval measures the count against the position the books held
   * on the count's business date. Showing the stored figure would promise one
   * variance and book another. Once approved, the stored lines ARE what was
   * booked, so they are what the owner should see.
   */
  const rows: DisplayRow[] = useMemo(() => {
    if (isPending && live) {
      return live.lines.map((l) => ({
        key: l.inventoryItemId,
        inventoryItemId: l.inventoryItemId,
        itemName: l.itemName,
        stockUnit: l.stockUnit,
        basePerStock: l.basePerStock,
        expectedBaseQty: l.expectedBaseQty,
        countedBaseQty: l.countedBaseQty,
        varianceBaseQty: l.varianceBaseQty,
        valueFils: l.valueDeltaFils,
        excluded: false,
        excludedKeptStock: false,
      }));
    }
    return count.items.map((line) => ({
      key: line.id,
      inventoryItemId: line.inventoryItemId,
      itemName: line.itemName ?? "Item",
      stockUnit: line.stockUnit ?? "",
      basePerStock: line.basePerStock || 1,
      expectedBaseQty: line.expectedBaseQty,
      countedBaseQty: line.countedBaseQty,
      varianceBaseQty: line.varianceBaseQty,
      // A pending count with no preview has no honest figure to show.
      valueFils: isApproved ? line.valueFils : null,
      excluded: line.excludedAt !== null,
      excludedKeptStock: line.excludedKeptStock === true,
    }));
  }, [isPending, isApproved, live, count.items]);

  /** The net money on the page: what approving would book, or what it booked. */
  const totalFils = useMemo(
    () =>
      rows.reduce(
        (sum, r) => (r.excluded ? sum : sum + (r.valueFils ?? 0)),
        0,
      ),
    [rows],
  );
  const hasMoney = rows.some((r) => !r.excluded && r.valueFils !== null);

  if (editing) {
    return (
      <div>
        {error && (
          <div className="bg-rush-red-bg text-rush-red mb-4 rounded-xl px-4 py-3 text-sm">
            {error}
          </div>
        )}

        <Card className="mb-4 p-5">
          <div className="flex flex-wrap items-start gap-4">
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
            The month this count&apos;s shrinkage is reported in. Stock updates
            now regardless — set this to a past date when you are counting for a
            month that has already closed.
          </p>
          <p className="text-ink-3 mt-1 text-xs">
            {count.effectiveAt
              ? "The time decides which of that day's deliveries were already on the shelf. Clear it to record that the time is not known."
              : "The time was never recorded for this count. Fill it in only if you know it — leaving it blank keeps the deliveries question open rather than answering it from a guess."}
          </p>
        </Card>

        <Card className="overflow-hidden p-0">
          {lines.map((l, i) => (
            <div
              key={l.inventoryItemId}
              className={`flex items-center gap-3 px-5 py-3 ${
                i > 0 ? "border-line-2 border-t" : ""
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold">{l.name}</div>
                <div className="text-ink-3 text-xs">
                  {l.basePerStock !== 1 &&
                  l.countedStockQty.trim() !== "" &&
                  Number.isFinite(Number(l.countedStockQty))
                    ? `${Number(l.countedStockQty)} ${l.stockUnit} = ${round(
                        stockToBaseQty(
                          Number(l.countedStockQty),
                          l.basePerStock,
                        ),
                      )} ${l.baseUnit}`
                    : `Counted in ${l.stockUnit}`}
                </div>
              </div>
              <Input
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                value={l.countedStockQty}
                onChange={(e) => updateLine(l.inventoryItemId, e.target.value)}
                placeholder="—"
                className="w-28 text-right font-mono"
                aria-label={`Counted ${l.name} in ${l.stockUnit}`}
              />
              <button
                type="button"
                onClick={() => removeLine(l.inventoryItemId)}
                className="text-ink-3 hover:text-rush-red shrink-0 rounded-lg p-2 transition-colors"
                aria-label={`Remove ${l.name} from this count`}
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </Card>

        {availableToAdd.length > 0 && (
          <Card className="mt-4 p-5">
            <Label htmlFor="addItem">Add an item the worker missed</Label>
            <Select
              id="addItem"
              value={addItemId}
              onChange={(e) => addLine(e.target.value)}
            >
              <option value="">Choose an item...</option>
              {availableToAdd.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} ({i.stockUnit})
                </option>
              ))}
            </Select>
          </Card>
        )}

        <p className="text-ink-3 mt-4 text-sm">
          {isApproved
            ? "Saving re-adjusts stock to the new counted amounts and re-dates the loss."
            : "Nothing is applied until you approve this count."}
        </p>

        <div className="mt-3 flex gap-2">
          <Button onClick={handleSave} disabled={loading}>
            {loading ? "Saving..." : "Save changes"}
          </Button>
          <Button
            variant="secondary"
            onClick={() => setEditing(false)}
            disabled={loading}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {error && (
        <div className="bg-rush-red-bg text-rush-red mb-4 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}

      {count.effectiveOn && (
        <p className="text-ink-3 mb-3 text-sm">
          Losses reported on{" "}
          <span className="text-ink font-semibold">{count.effectiveOn}</span>
        </p>
      )}

      {(isPending || isApproved) && live && live.sameDayReceipts.length > 0 && (
        <Card className="mb-4 border-amber-300 bg-amber-50/60 p-5">
          <div className="flex items-start gap-2">
            <AlertTriangle
              size={16}
              className="mt-0.5 shrink-0 text-amber-600"
            />
            <div className="min-w-0">
              <h3 className="text-sm font-bold">
                {live.sameDayReceipts.length === 1
                  ? "A delivery is dated the same day as this count"
                  : `${live.sameDayReceipts.length} deliveries are dated the same day as this count`}
              </h3>
              <p className="text-ink-2 mt-1 text-sm">
                {count.effectiveAt ? (
                  <>
                    This count was taken at{" "}
                    <span className="font-semibold">
                      {bahrainTimeOf(count.effectiveAt)}
                    </span>
                    . Where a delivery&apos;s own arrival time was recorded, the
                    order below is worked out from the two times and you are not
                    asked. Where it was not, Rush OS assumes the goods were{" "}
                    <span className="font-semibold">already on the shelf</span>{" "}
                    — right if the shelf is counted at or after closing — and
                    you can say otherwise.
                  </>
                ) : (
                  <>
                    No time was recorded for this count, so the order cannot be
                    worked out from the clock. Rush OS assumes the goods were{" "}
                    <span className="font-semibold">already on the shelf</span>,
                    which is right if your worker counts at or after closing.
                    Tick any that arrived <em>after</em> the count.
                  </>
                )}
              </p>
              <p className="text-ink-2 mt-1 text-sm">
                Your answer is <span className="font-semibold">saved</span>{" "}
                against this count, so you are asked once and a re-run from
                anywhere books the same figures.
              </p>
            </div>
          </div>

          <div className="mt-3 space-y-2">
            {live.sameDayReceipts.map((r) => {
              const forgotten = forgetOrder.includes(r.purchaseId);
              return (
                <div
                  key={r.purchaseId}
                  className="rounded-lg bg-white/70 px-3 py-2 text-sm"
                >
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={receivedAfter.includes(r.purchaseId)}
                      onChange={() => toggleReceivedAfter(r.purchaseId)}
                      disabled={refreshing || loading}
                      className="size-4 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="font-semibold">{r.supplierName}</span>
                      <span className="text-ink-3">
                        {" "}
                        · {r.purchasedOn} ·{" "}
                        {r.effectiveAt ? (
                          <span className="font-mono">
                            {bahrainTimeOf(r.effectiveAt)}
                          </span>
                        ) : (
                          "time not recorded"
                        )}{" "}
                        · {formatFils(r.totalFils)} BHD
                        {r.status === "needs_review" && " · still in review"}
                      </span>
                    </span>
                    <Link
                      href={r.href}
                      className="text-navy shrink-0 text-xs font-semibold hover:underline"
                    >
                      View
                    </Link>
                  </label>
                  <div className="text-ink-3 mt-1 flex flex-wrap items-center gap-2 pl-7 text-xs">
                    <span>
                      {forgotten
                        ? "Saved answer will be cleared — the recorded times decide"
                        : ORDER_SOURCE_LABEL[r.orderSource]}
                    </span>
                    {r.orderSource === "saved" && (
                      <button
                        type="button"
                        onClick={() => toggleForget(r.purchaseId)}
                        disabled={refreshing || loading}
                        className="text-navy font-semibold hover:underline disabled:opacity-50"
                      >
                        {forgotten ? "Keep it" : "Clear saved answer"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="text-ink-3 mt-2 text-xs">
            Arrived after the count &rarr; its goods are left out of the
            expected quantity, so the count is not charged for stock that was
            not there yet.
          </p>
        </Card>
      )}

      {isPending && live && live.pending.length > 0 && (
        <Card className="mb-4 p-5">
          <h3 className="text-sm font-bold">
            {live.pending.length === 1
              ? "1 movement for this date is still waiting for approval"
              : `${live.pending.length} movements for this date are still waiting for approval`}
          </h3>
          <p className="text-ink-2 mt-1 text-sm">
            These are already included in the expected quantities below, so the
            figures are right either way — approving this count first will not
            double-count them. They are listed because they usually explain a
            difference that otherwise looks unaccountable.
          </p>
          <div className="mt-3 space-y-1.5">
            {live.pending.map((p) => (
              <div
                key={`${p.kind}-${p.sourceId}-${p.inventoryItemId}`}
                className="flex items-center gap-2 text-sm"
              >
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-semibold">{p.itemName}</span>
                  <span className="text-ink-3">
                    {" "}
                    · {p.kind === "purchase" ? "delivery" : "waste"} ·{" "}
                    {p.effectiveOn}
                  </span>
                </span>
                <span
                  className={`shrink-0 font-mono text-xs font-semibold ${
                    p.qtyDelta < 0 ? "text-rush-red" : "text-emerald-600"
                  }`}
                >
                  {p.qtyDelta > 0 ? "+" : "−"}
                  {Math.abs(round(toStock(p.qtyDelta, p.basePerStock)))}{" "}
                  {p.stockUnit}
                </span>
                <Link
                  href={p.href}
                  className="text-navy shrink-0 text-xs font-semibold hover:underline"
                >
                  Review
                </Link>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card className="overflow-hidden p-0">
        <div
          className={`text-ink-3 grid ${gridCols} gap-2 border-b border-line-2 px-5 py-3 text-[11px] font-bold tracking-wider uppercase`}
        >
          <div>Item</div>
          <div className="text-right">Expected</div>
          <div className="text-right">Counted</div>
          <div className="text-right">Variance</div>
          <div className="text-right">Value (BHD)</div>
          {isApproved && <div className="text-right">Actions</div>}
        </div>
        {rows.map((row, i) => (
          <div
            key={row.key}
            className={`grid ${gridCols} items-center gap-2 px-5 py-3 text-sm ${
              i > 0 ? "border-line-2 border-t" : ""
            } ${row.excluded ? "opacity-55" : ""}`}
          >
            <div className="min-w-0 font-semibold">
              {row.itemName}
              {row.stockUnit && (
                <span className="text-ink-3 ml-1 text-xs font-normal">
                  ({row.stockUnit})
                </span>
              )}
              {row.excluded && (
                <span className="text-ink-3 mt-0.5 block text-[11px] font-normal">
                  Excluded ·{" "}
                  {row.excludedKeptStock
                    ? "stock kept as counted"
                    : "stock reverted"}
                </span>
              )}
            </div>
            <div className="text-ink-2 text-right font-mono">
              {round(toStock(row.expectedBaseQty, row.basePerStock))}
            </div>
            <div className="text-right font-mono">
              {round(toStock(row.countedBaseQty, row.basePerStock))}
            </div>
            <div className="text-right font-mono">
              {row.excluded ? (
                <span className="text-ink-3">—</span>
              ) : (
                varianceCell(row)
              )}
            </div>
            <div className="text-right font-mono">
              {row.excluded ? (
                <span className="text-ink-3">—</span>
              ) : (
                moneyCell(row.valueFils)
              )}
            </div>
            {isApproved && (
              <div className="flex items-center justify-end gap-1">
                {row.excluded ? (
                  <button
                    type="button"
                    onClick={() => lineAction(row.inventoryItemId, "restore")}
                    disabled={loading}
                    className="text-navy rounded-lg px-2 py-1 text-xs font-semibold hover:underline"
                  >
                    Restore
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        lineAction(row.inventoryItemId, "exclude_keep_stock")
                      }
                      disabled={loading}
                      title="Keep the stock, drop this item from the reports"
                      aria-label={`Keep stock and drop ${row.itemName} from reports`}
                      className="text-ink-3 hover:text-navy rounded-lg p-1.5 transition-colors"
                    >
                      <EyeOff size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        lineAction(row.inventoryItemId, "exclude_revert_stock")
                      }
                      disabled={loading}
                      title="Undo this item — put its stock back too"
                      aria-label={`Undo ${row.itemName} and revert its stock`}
                      className="text-ink-3 hover:text-rush-red rounded-lg p-1.5 transition-colors"
                    >
                      <Undo2 size={15} />
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}

        {hasMoney && (
          <div
            className={`grid ${gridCols} border-line-2 bg-paper-2 items-center gap-2 border-t-2 px-5 py-3 text-sm`}
          >
            <div className="text-ink-2 min-w-0 text-[11px] font-bold tracking-wider uppercase">
              {isApproved ? "Booked" : "If you approve"}
            </div>
            <div />
            <div />
            <div className="text-ink-3 text-right text-xs">
              {rows.filter((r) => !r.excluded && r.varianceBaseQty !== 0).length}{" "}
              of {rows.length} differ
            </div>
            <div className="text-right font-mono">{moneyCell(totalFils)}</div>
            {isApproved && <div />}
          </div>
        )}
      </Card>

      {isPending && live && (
        <p className="text-ink-3 mt-2 text-sm">
          {totalFils < 0
            ? `Approving books a net loss of ${formatFils(Math.abs(totalFils))} BHD`
            : totalFils > 0
              ? `Approving books a net gain of ${formatFils(totalFils)} BHD`
              : "Approving books no net loss or gain"}
          {" · "}
          {live.countedItems} item{live.countedItems !== 1 ? "s" : ""} counted
          {live.uncounted.length > 0 &&
            ` · ${live.uncounted.length} not counted`}
          {refreshing && " · recalculating…"}
        </p>
      )}

      {isPending && live && live.uncounted.length > 0 && (
        <Card className="mt-4 p-5">
          <h3 className="text-sm font-bold">
            {live.uncounted.length} item
            {live.uncounted.length !== 1 ? "s were" : " was"} not counted
          </h3>
          <p className="text-ink-2 mt-1 text-sm">
            Left blank, not counted as empty. Nothing is adjusted for{" "}
            {live.uncounted.length !== 1 ? "these" : "this"} — stock and value
            stay exactly as they are, and no loss or gain is booked. An item
            counted as <span className="font-mono font-semibold">0</span> would
            appear in the table above instead.
          </p>
          <div className="text-ink-2 mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {live.uncounted.map((u) => (
              <span key={u.id}>
                {u.name}
                <span className="text-ink-3"> ({u.stockUnit})</span>
              </span>
            ))}
          </div>
        </Card>
      )}

      {canEdit && (
        <div className="mt-4">
          <Button variant="secondary" onClick={startEditing} disabled={loading}>
            <Pencil size={16} className="mr-1" />
            Edit counts
          </Button>
        </div>
      )}

      {isPending && (
        <>
          <p className="text-ink-3 mt-4 text-sm">
            Each counted item is compared with what the books say was on the
            shelf on{" "}
            <span className="text-ink font-semibold">
              {live?.effectiveOn ?? count.effectiveOn ?? "the count date"}
            </span>
            , and only the difference is applied — sales, deliveries and waste
            recorded since then are kept, so it does not matter whether you
            approve this before or after them. A shortage posts a loss; a
            surplus adds value. The difference is priced at each item&apos;s
            average cost, which this does not change.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              onClick={() => handleReview("approve")}
              disabled={loading || refreshing}
            >
              <Check size={16} className="mr-1" />
              Approve &amp; reconcile
            </Button>
            <Button
              variant="secondary"
              onClick={() => handleReview("reject")}
              disabled={loading || refreshing}
              className="text-rush-red"
            >
              <X size={16} className="mr-1" />
              Reject
            </Button>
            {live && (
              <Button
                variant="secondary"
                onClick={() => refreshPreview(receivedAfter)}
                disabled={loading || refreshing}
                title="Work the figures out again from the current books"
              >
                <RefreshCw size={16} className="mr-1" />
                {refreshing ? "Refreshing..." : "Refresh figures"}
              </Button>
            )}
          </div>
        </>
      )}

      {isApproved && (
        <>
          <p className="text-ink-3 mt-4 text-sm">
            Per item, the eye icon drops one line from the reports while leaving
            its stock exactly as counted — for a difference that is not a real
            loss or gain, like finding stock you had already paid for. The undo
            arrow also puts that item&apos;s stock back. Everything else on the
            count is untouched either way.
          </p>
          <p className="text-ink-3 mt-2 text-sm">
            <span className="font-semibold">Remove record</span> keeps the stock
            where this count put it and takes the count out of the variance
            reports; the record and its lines are kept either way, so nothing
            you counted is ever lost.{" "}
            <span className="font-semibold">Void &amp; revert</span> also puts
            the stock back to what it was before the count.
          </p>
          <p className="text-ink-3 mt-2 text-sm">
            <span className="font-semibold">Re-run</span> keeps every counted
            number and measures it again against the books as they stand now.
            Use it when a delivery or waste entry this count was measured
            against has since been rejected, re-sized or re-dated — the counted
            quantities are still right, the position they were compared against
            is not.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="secondary" onClick={handleRerun} disabled={loading}>
              <RefreshCw size={16} className="mr-1" />
              Re-run against current books
            </Button>
            <Button variant="secondary" onClick={handleDelete} disabled={loading}>
              <Trash2 size={16} className="mr-1" />
              Remove record (keep stock)
            </Button>
            <Button
              variant="secondary"
              onClick={handleVoid}
              disabled={loading}
              className="text-rush-red"
            >
              <Undo2 size={16} className="mr-1" />
              Void &amp; revert stock
            </Button>
          </div>
        </>
      )}

      {!isPending && !isApproved && (
        <p className="text-ink-3 mt-4 text-sm">
          This count is no longer in the reports. The record and every line the
          worker counted are kept on purpose, so what was counted can always be
          checked.{" "}
          {count.notes
            ? "The note above says whether its stock change was kept or put back."
            : "Whether its stock change was kept or put back depends on how it was closed — a removed record keeps it, a void puts it back."}
        </p>
      )}
    </div>
  );
}
