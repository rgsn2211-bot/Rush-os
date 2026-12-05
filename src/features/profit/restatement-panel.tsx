"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { RestatementPreview } from "@/services/cost-restatement";
import type { CostRestatement } from "@/types/inventory";
import { formatFils, formatFilsRate } from "@/lib/calculations/currency";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";

const GREEN = "var(--color-rush-green, #1a7f4b)";
const RED = "var(--color-rush-red, #c0392b)";

function signed(fils: number): string {
  return `${fils < 0 ? "−" : ""}${formatFils(Math.abs(fils))}`;
}

interface Props {
  itemId: string;
  itemName: string;
  baseUnit: string;
  /** The item's live cost per base unit, for the "from" side. */
  currentRateFils: number;
  costingMethod: "weighted_average" | "fixed";
  /** The highest price ever paid, when it is below the average. */
  highestPurchaseFils: number | null;
  history: CostRestatement[];
}

/**
 * Re-cost an item's past consumption.
 *
 * The audit found three items whose weighted average sits ABOVE their own
 * highest-ever purchase price — a figure no sequence of purchases can produce,
 * and one that mis-costs every past sale of that item. The cost breakdown panel
 * flags them; this is where they get fixed.
 *
 * Preview is mandatory and never stored: it is computed from the ledger at the
 * moment of applying, because a saved one goes stale as soon as anything is
 * imported into the period.
 */
export function RestatementPanel({
  itemId,
  itemName,
  baseUnit,
  currentRateFils,
  costingMethod,
  highestPurchaseFils,
  history,
}: Props) {
  const router = useRouter();
  const [rate, setRate] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [setItemFixed, setSetItemFixed] = useState(false);
  const [preview, setPreview] = useState<RestatementPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rateNum = rate === "" ? null : Number(rate);
  const applied = history.filter((h) => h.status === "applied");

  const body = () => ({
    inventoryItemId: itemId,
    newRateFils: rateNum,
    // Empty means all of this item's history; the service resolves it to real
    // dates before anything is stored.
    periodFrom: from || null,
    periodTo: to || null,
  });

  const runPreview = async () => {
    if (rateNum === null || Number.isNaN(rateNum)) {
      setError(`Enter the cost per ${baseUnit}`);
      return;
    }
    setBusy(true);
    setError(null);
    const res = await fetch("/api/restatements", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body()),
    });
    const data = await res.json().catch(() => null);
    setBusy(false);
    if (!res.ok) {
      setPreview(null);
      setError(typeof data?.error === "string" ? data.error : "Preview failed");
      return;
    }
    setPreview(data as RestatementPreview);
  };

  const apply = async (acceptOverlap: boolean) => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    const res = await fetch("/api/restatements", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...body(),
        // The resolved period, so what is applied is exactly what was previewed
        // even if the owner left the dates empty.
        periodFrom: preview.periodFrom,
        periodTo: preview.periodTo,
        note: note || undefined,
        setItemFixed,
        acceptOverlap,
      }),
    });
    const data = await res.json().catch(() => null);
    setBusy(false);
    if (!res.ok) {
      setError(typeof data?.error === "string" ? data.error : "Could not apply");
      return;
    }
    setPreview(null);
    setRate("");
    setNote("");
    router.refresh();
  };

  const reverse = async (id: string) => {
    if (
      !window.confirm(
        "Reverse this restatement? Every movement it re-costed goes back to " +
          "what it originally cost, unless a later restatement still covers it.",
      )
    ) {
      return;
    }
    setBusy(true);
    const res = await fetch("/api/restatements", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ restatementId: id }),
    });
    setBusy(false);
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      setError(
        typeof data?.error === "string" ? data.error : "Could not reverse",
      );
      return;
    }
    router.refresh();
  };

  return (
    <Card className="p-0">
      <div className="border-line-2 flex flex-wrap items-center justify-between gap-2 border-b px-5 py-4">
        <div>
          <h2 className="text-base font-bold">Re-cost past consumption</h2>
          <p className="text-ink-3 mt-0.5 text-xs">
            Fixes what {itemName} cost in a period already closed — reversibly
          </p>
        </div>
        {applied.length > 0 && (
          <Badge variant="blue">
            {applied.length} in force
          </Badge>
        )}
      </div>

      <CardContent className="flex flex-col gap-4">
        <div className="text-ink-2 text-sm">
          Costed at{" "}
          <span className="font-mono font-bold">
            {formatFilsRate(currentRateFils)} BHD
          </span>{" "}
          per {baseUnit} ({costingMethod === "fixed" ? "fixed" : "weighted average"}).
          {highestPurchaseFils !== null &&
            currentRateFils > highestPurchaseFils && (
              /*
               * The Vanila Powder / LowFat Milk / cling film case. Worth saying
               * out loud on this panel specifically, because it is the reason
               * the panel exists: no sequence of purchases can produce an
               * average above the highest price ever paid, so the figure came
               * from a count revaluation or seeded stock and every past sale of
               * the item is mis-costed.
               */
              <>
                {" "}
                <span className="text-rush-red font-semibold">
                  That is above the highest price ever paid for it (
                  {formatFilsRate(highestPurchaseFils)} BHD), which no sequence
                  of purchases can produce.
                </span>
              </>
            )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <Label htmlFor="rst-rate">Cost per {baseUnit} (BHD)</Label>
            <Input
              id="rst-rate"
              type="number"
              step="0.001"
              min="0"
              value={rate}
              onChange={(e) => {
                setRate(e.target.value);
                setPreview(null);
              }}
              placeholder={formatFilsRate(currentRateFils)}
            />
            {/* Fils, not BHD: recipes are costed per base unit and the rate is
                routinely sub-fil (milk 0.54 fils/ml). */}
            <p className="text-ink-3 mt-1 text-xs">In fils per {baseUnit}</p>
          </div>
          <div>
            <Label htmlFor="rst-from">From (optional)</Label>
            <Input
              id="rst-from"
              type="date"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setPreview(null);
              }}
            />
          </div>
          <div>
            <Label htmlFor="rst-to">To (optional)</Label>
            <Input
              id="rst-to"
              type="date"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setPreview(null);
              }}
            />
          </div>
          <div className="flex items-end">
            <Button onClick={runPreview} disabled={busy || rate === ""}>
              {busy ? "Working…" : "Preview"}
            </Button>
          </div>
        </div>
        <p className="text-ink-3 -mt-2 text-xs">
          Leave both dates empty to re-cost all of this item&rsquo;s history.
        </p>

        {error && <p className="text-rush-red text-sm">{error}</p>}

        {preview && <PreviewBody preview={preview} baseUnit={baseUnit} />}

        {preview && preview.rowCount > 0 && (
          <div className="border-line-2 flex flex-col gap-3 border-t pt-4">
            <div>
              <Label htmlFor="rst-note">Why (optional)</Label>
              <Input
                id="rst-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="e.g. the 2026-11-12 receipt was entered per can, not per ml"
              />
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={setItemFixed}
                onChange={(e) => setSetItemFixed(e.target.checked)}
              />
              <span>
                Also cost this item at {rate || "this rate"} going forward
                {/* Otherwise the past is corrected and the next sale is costed
                    at the same wrong average all over again. */}
                <span className="text-ink-3 block text-xs">
                  Switches it to fixed costing, so new sales agree with the
                  corrected past. Reversing this restatement puts it back.
                </span>
              </span>
            </label>

            {preview.overlaps.length > 0 ? (
              <OverlapDecision
                preview={preview}
                busy={busy}
                onSupersede={() => apply(true)}
                onNarrow={(date) => {
                  setFrom(date);
                  setPreview(null);
                }}
              />
            ) : (
              <div>
                <Button onClick={() => apply(false)} disabled={busy}>
                  {busy ? "Applying…" : "Apply restatement"}
                </Button>
              </div>
            )}
          </div>
        )}
      </CardContent>

      {history.length > 0 && (
        <div className="border-line-2 border-t">
          <div className="border-line-2 border-b px-5 py-3">
            <h3 className="text-sm font-bold">Restatement history</h3>
            <p className="text-ink-3 mt-0.5 text-xs">
              Reversed ones are kept — the record of what was corrected and when
            </p>
          </div>
          <div className="flex flex-col">
            {[...history].reverse().map((h) => (
              <div
                key={h.id}
                className="border-line-2 flex flex-wrap items-center gap-3 border-b px-5 py-3 last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold">
                    {h.periodFrom} &rarr; {h.periodTo} ·{" "}
                    <span className="font-mono">
                      {formatFilsRate(h.oldRateFils)} &rarr;{" "}
                      {formatFilsRate(h.newRateFils)}
                    </span>{" "}
                    BHD/{baseUnit}
                  </div>
                  <div className="text-ink-3 text-xs">
                    {h.status === "applied" ? "In force" : "Reversed"}
                    {h.setItemFixed ? " · also set the item to fixed" : ""}
                    {h.note ? ` · ${h.note}` : ""}
                  </div>
                </div>
                {h.status === "applied" ? (
                  <button
                    type="button"
                    onClick={() => reverse(h.id)}
                    disabled={busy}
                    className="text-ink-2 hover:text-rush-red text-sm font-semibold disabled:opacity-50"
                  >
                    Reverse
                  </button>
                ) : (
                  <Badge>Reversed</Badge>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

/** ΔCOGS and ΔNet profit per month, and what it does to each product. */
function PreviewBody({
  preview,
  baseUnit,
}: {
  preview: RestatementPreview;
  baseUnit: string;
}) {
  if (preview.rowCount === 0) {
    return (
      <div className="border-line-2 border-t pt-4 text-sm">
        Nothing was consumed between {preview.periodFrom} and {preview.periodTo},
        so there is nothing to re-cost.
      </div>
    );
  }

  const v = preview.varianceFils;
  return (
    <div className="border-line-2 flex flex-col gap-4 border-t pt-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Movements" value={String(preview.rowCount)} />
        <Tile
          label="Cost as recorded"
          value={`${signed(preview.originalCogsFils)} BHD`}
        />
        <Tile
          label="Cost restated"
          value={`${signed(preview.restatedCogsFils)} BHD`}
        />
        <Tile
          label="Net profit changes by"
          value={`${v >= 0 ? "+" : "−"}${formatFils(Math.abs(v))} BHD`}
          accent={v >= 0 ? GREEN : RED}
        />
      </div>

      <div className="text-ink-3 text-xs">
        {preview.qtyBase} {baseUnit} re-costed from{" "}
        <span className="font-mono">{formatFilsRate(preview.oldRateFils)}</span>{" "}
        to <span className="font-mono">{formatFilsRate(preview.newRateFils)}</span>{" "}
        BHD per {baseUnit}. COGS moves by {signed(preview.posCogsVarianceFils)},
        losses by {signed(preview.lossesVarianceFils)} — the same figure split
        the way the Profit page reads it.
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-line-2 border-b">
              <th className="text-ink-3 px-3 py-2 text-left text-xs font-semibold uppercase">
                Month
              </th>
              <th className="text-ink-3 px-3 py-2 text-right text-xs font-semibold uppercase">
                Quantity
              </th>
              <th className="text-ink-3 px-3 py-2 text-right text-xs font-semibold uppercase">
                As recorded
              </th>
              <th className="text-ink-3 px-3 py-2 text-right text-xs font-semibold uppercase">
                Restated
              </th>
              <th className="text-ink-3 px-3 py-2 text-right text-xs font-semibold uppercase">
                Net profit
              </th>
            </tr>
          </thead>
          <tbody>
            {preview.byMonth.map((m) => (
              <tr key={m.month} className="border-line-2 border-b last:border-b-0">
                <td className="px-3 py-2 font-semibold">{m.month}</td>
                <td className="px-3 py-2 text-right font-mono">
                  {m.qtyBase} {baseUnit}
                </td>
                <td className="text-ink-3 px-3 py-2 text-right font-mono">
                  {signed(m.originalCogsFils)}
                </td>
                <td className="px-3 py-2 text-right font-mono font-semibold">
                  {signed(m.restatedCogsFils)}
                </td>
                <td
                  className="px-3 py-2 text-right font-mono"
                  style={{ color: m.varianceFils >= 0 ? GREEN : RED }}
                >
                  {m.varianceFils >= 0 ? "+" : "−"}
                  {formatFils(Math.abs(m.varianceFils))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {preview.products.length > 0 && (
        <div>
          <h4 className="mb-2 text-sm font-bold">
            What it does to your menu costs
          </h4>
          <p className="text-ink-3 mb-2 text-xs">
            Recipe cost and margin follow the item&rsquo;s live cost, so these
            only change if you also cost it at the new rate going forward.
          </p>
          <div className="flex flex-col">
            {preview.products.map((p) => (
              <div
                key={p.productId}
                className="border-line-2 flex items-center gap-3 border-b py-2 text-sm last:border-b-0"
              >
                <span className="min-w-0 flex-1 font-semibold">{p.name}</span>
                <span className="text-ink-3 font-mono text-xs">
                  {p.qtyBase} {baseUnit}
                </span>
                <span className="text-ink-3 font-mono">
                  {formatFils(p.oldLineCostFils)}
                </span>
                <span className="text-ink-3">&rarr;</span>
                <span className="font-mono font-semibold">
                  {formatFils(p.newLineCostFils)}
                </span>
                <span
                  className="w-20 text-right font-mono text-xs"
                  style={{ color: p.deltaFils <= 0 ? GREEN : RED }}
                >
                  {p.deltaFils >= 0 ? "+" : "−"}
                  {formatFils(Math.abs(p.deltaFils))}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * An overlapping restatement is reported, never silently merged.
 *
 * The owner decides which correction governs the shared days. Nothing is
 * applied until they do — the same discipline as the two 24.565 BHD card
 * payouts the audit cleared: the system must not decide, on a resemblance, that
 * two records are really one.
 */
function OverlapDecision({
  preview,
  busy,
  onSupersede,
  onNarrow,
}: {
  preview: RestatementPreview;
  busy: boolean;
  onSupersede: () => void;
  onNarrow: (date: string) => void;
}) {
  const first = preview.overlaps[0];
  return (
    <div className="border-line rounded-lg border bg-amber-50/60 px-4 py-3">
      <h4 className="text-sm font-bold">
        This period already has{" "}
        {preview.overlaps.length === 1
          ? "a restatement"
          : `${preview.overlaps.length} restatements`}
      </h4>
      <ul className="text-ink-2 mt-1 mb-3 flex flex-col gap-1 text-xs">
        {preview.overlaps.map((o) => (
          <li key={o.restatement.id}>
            <span className="font-mono">
              {o.overlap.periodFrom} &rarr; {o.overlap.periodTo}
            </span>{" "}
            is already costed at{" "}
            <span className="font-mono">
              {formatFilsRate(o.restatement.newRateFils)} BHD
            </span>
            .
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onSupersede} disabled={busy}>
          {busy ? "Applying…" : "Let this one win over those days"}
        </Button>
        {first.narrowTo && (
          <Button
            variant="secondary"
            onClick={() => onNarrow(first.narrowTo as string)}
            disabled={busy}
          >
            Start on {first.narrowTo} instead
          </Button>
        )}
      </div>
      {!first.narrowTo && (
        <p className="text-ink-3 mt-2 text-xs">
          The existing restatement covers the whole of this period, so the only
          choice is to replace it or to stop.
        </p>
      )}
    </div>
  );
}

function Tile({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="border-line bg-bg rounded-lg border px-3 py-2">
      <div className="text-ink-3 text-xs font-semibold uppercase">{label}</div>
      <div className="mt-0.5 font-mono text-sm font-bold" style={{ color: accent }}>
        {value}
      </div>
    </div>
  );
}
