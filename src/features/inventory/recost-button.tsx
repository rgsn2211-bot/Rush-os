"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { formatFils } from "@/lib/calculations/currency";

interface RecostButtonProps {
  itemId: string;
  itemName: string;
}

interface RecostResult {
  ran: boolean;
  rowsTouched: number;
  cogsDeltaFils: number;
  valueBeforeFils: number;
  valueAfterFils: number;
  skippedReason?: "no_events" | "too_far_back" | "run_in_progress";
}

const SKIP_MESSAGE: Record<string, string> = {
  no_events: "Nothing was recorded for this item on or after that date.",
  too_far_back:
    "That is further back than a routine correction reaches. Tick the box below to run it anyway.",
  run_in_progress:
    "An earlier correction for this item never finished. Reload and try again — if it keeps happening, something interrupted it mid-run.",
};

/**
 * Re-cost one item's history from a date forward.
 *
 * This repairs costs that were already recorded wrong — typically because a
 * delivery was approved days after it arrived, so the sales in between were
 * priced as if the goods were not on the shelf. New approvals handle this on
 * their own; this is the recovery path for what is already in the books.
 *
 * It rewrites recorded COGS, which moves past reports, so it is never run
 * automatically across every item and it always reports what it changed.
 */
export function RecostButton({ itemId, itemName }: RecostButtonProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [fromDate, setFromDate] = useState("");
  const [force, setForce] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RecostResult | null>(null);

  async function handleRecost() {
    setLoading(true);
    setError(null);
    setResult(null);

    const res = await fetch(`/api/inventory/${itemId}/recost`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromDate, force }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(
        typeof data.error === "string" ? data.error : "Re-costing failed",
      );
      setLoading(false);
      return;
    }

    setResult((await res.json()) as RecostResult);
    setLoading(false);
    router.refresh();
  }

  if (!open) {
    return (
      <Button variant="ghost" onClick={() => setOpen(true)}>
        Re-cost history
      </Button>
    );
  }

  return (
    <div className="border-line bg-bg mt-3 rounded-xl border p-4 text-sm">
      <p className="font-semibold">Re-cost {itemName}</p>
      <p className="text-ink-2 mt-1 text-[13px]">
        Recalculates what everything sold, wasted or counted since this date
        actually cost, using the deliveries as they are recorded now. Quantities
        never change — only the cost attached to them.
      </p>

      <label className="mt-3 block">
        <span className="text-ink-2 text-xs font-medium">Start from</span>
        <input
          type="date"
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          className="border-line-2 mt-1 w-full rounded-lg border px-3 py-2 text-sm"
        />
      </label>

      {result?.skippedReason === "too_far_back" && (
        <label className="mt-3 flex items-start gap-2">
          <input
            type="checkbox"
            checked={force}
            onChange={(e) => setForce(e.target.checked)}
            className="mt-0.5"
          />
          <span className="text-ink-2 text-[13px]">
            Go back that far anyway. This will change reports for months you may
            have already closed off.
          </span>
        </label>
      )}

      {error && <p className="text-rush-red mt-3 text-[13px]">{error}</p>}

      {result && !result.ran && (
        <p className="text-ink-2 mt-3 text-[13px]">
          {SKIP_MESSAGE[result.skippedReason ?? ""] ?? "Nothing to correct."}
        </p>
      )}

      {result?.ran && (
        <div className="border-line-2 mt-3 rounded-lg border p-3 text-[13px]">
          {result.rowsTouched === 0 ? (
            <p>Everything was already costed correctly — nothing changed.</p>
          ) : (
            <>
              <p className="font-semibold">
                Corrected {result.rowsTouched} entr
                {result.rowsTouched === 1 ? "y" : "ies"}.
              </p>
              <p className="text-ink-2 mt-1">
                Cost of goods {result.cogsDeltaFils >= 0 ? "up" : "down"} by{" "}
                {formatFils(Math.abs(result.cogsDeltaFils))} BHD. Stock value{" "}
                {formatFils(result.valueBeforeFils)} →{" "}
                {formatFils(result.valueAfterFils)} BHD.
              </p>
            </>
          )}
        </div>
      )}

      <div className="mt-4 flex gap-2">
        <Button onClick={handleRecost} disabled={loading || !fromDate}>
          {loading ? "Working..." : "Re-cost"}
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)} disabled={loading}>
          Close
        </Button>
      </div>
    </div>
  );
}
