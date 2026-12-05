"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type {
  CommissionRecompute,
  CommissionRecomputePreview,
  DeliveryPlatform,
  DeliveryPlatformRate,
} from "@/types/delivery";
import { formatFils } from "@/lib/calculations/currency";
import { bpsToPct } from "@/lib/calculations/delivery-rates";
import { todayInBahrain } from "@/lib/dates";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Plus, Trash2, RotateCcw } from "lucide-react";

/**
 * Rate history and historical commission correction, per platform.
 *
 * The problem this answers: a day's commission was worked out once, at EOD
 * approval, from whatever the platform's rate said at that moment, and nothing
 * recorded which rate that was. Beanz is configured at 12.5% while 421,929 fils
 * of its gross accrued at exactly 10.00% — the rate change was made and never
 * reached the figures, and the data did not show it.
 *
 * So: rates are dated, the rate used is recorded on each accrual from now on,
 * and a wrong historical accrual can be previewed and corrected.
 */
export function RateHistoryPanel({
  platforms,
  ratesByPlatform,
  recomputes,
}: {
  platforms: DeliveryPlatform[];
  ratesByPlatform: Record<string, DeliveryPlatformRate[]>;
  recomputes: CommissionRecompute[];
}) {
  const [platformId, setPlatformId] = useState(platforms[0]?.id ?? "");
  const platform = platforms.find((p) => p.id === platformId);
  const rates = ratesByPlatform[platformId] ?? [];

  if (platforms.length === 0) return null;

  return (
    <Card className="mt-5">
      <CardContent>
        <h2 className="text-ink text-base font-bold">
          Rate history & past commission
        </h2>
        <p className="text-ink-3 mt-1 mb-4 text-sm">
          A rate applies from a date. Changing a platform&apos;s rate above only
          affects days closed from now on — these dated rates are what past days
          are measured against, and what a correction uses.
        </p>

        {platforms.length > 1 && (
          <div className="mb-4 max-w-xs">
            <Label htmlFor="rate-platform">Platform</Label>
            <Select
              id="rate-platform"
              value={platformId}
              onChange={(e) => setPlatformId(e.target.value)}
            >
              {platforms.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
        )}

        {platform && (
          <>
            <RateList platformId={platformId} rates={rates} />
            <AddRate platformId={platformId} />
            <Recompute platform={platform} />
            <RecomputeHistory
              recomputes={recomputes.filter(
                (r) => r.platformId === platformId,
              )}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function RateList({
  platformId,
  rates,
}: {
  platformId: string;
  rates: DeliveryPlatformRate[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function remove(rateId: string) {
    setError(null);
    setBusy(rateId);
    const res = await fetch(
      `/api/delivery/rates?platformId=${platformId}&rateId=${rateId}`,
      { method: "DELETE" },
    );
    setBusy(null);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to delete");
      return;
    }
    router.refresh();
  }

  if (rates.length === 0) {
    return (
      <p className="text-ink-3 text-sm">
        No dated rates yet for this platform.
      </p>
    );
  }

  return (
    <div>
      <div className="border-line overflow-x-auto rounded-xl border">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-line-2 text-ink-3 border-b text-left text-xs">
              <th className="px-4 py-2.5 font-semibold">From</th>
              <th className="px-4 py-2.5 text-right font-semibold">
                Commission
              </th>
              <th className="px-4 py-2.5 text-right font-semibold">
                Per order
              </th>
              <th className="px-4 py-2.5 font-semibold">Note</th>
              <th className="px-4 py-2.5" />
            </tr>
          </thead>
          <tbody>
            {rates.map((r, i) => (
              <tr key={r.id} className="border-line-2 border-b last:border-0">
                <td className="px-4 py-2.5 font-mono font-semibold">
                  {r.effectiveFrom}
                  {i === 0 && (
                    <Badge variant="green" className="ml-2">
                      Current
                    </Badge>
                  )}
                </td>
                <td className="px-4 py-2.5 text-right font-mono">
                  {bpsToPct(r.commissionBps)}%
                </td>
                <td className="px-4 py-2.5 text-right font-mono">
                  {formatFils(r.fixedFeeFils)}
                </td>
                <td className="text-ink-3 px-4 py-2.5 text-xs">
                  {r.note ?? "—"}
                </td>
                <td className="px-4 py-2.5 text-right">
                  <button
                    type="button"
                    onClick={() => remove(r.id)}
                    disabled={busy === r.id}
                    className="text-ink-3 hover:text-rush-red p-1"
                    aria-label={`Delete the rate from ${r.effectiveFrom}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-3 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}
    </div>
  );
}

function AddRate({ platformId }: { platformId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(todayInBahrain());
  const [pct, setPct] = useState("");
  const [fee, setFee] = useState("0");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    if (!(Number(pct) >= 0)) {
      setError("Enter the commission percentage.");
      return;
    }
    setSaving(true);
    const res = await fetch("/api/delivery/rates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platformId,
        effectiveFrom: from,
        commissionPct: Number(pct),
        fixedFeeBhd: Number(fee) || 0,
        note: note.trim() || undefined,
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    setOpen(false);
    setPct("");
    setNote("");
    router.refresh();
  }

  if (!open) {
    return (
      <Button
        size="sm"
        variant="secondary"
        className="mt-3"
        onClick={() => setOpen(true)}
      >
        <Plus size={15} className="mr-1" />
        Add a rate change
      </Button>
    );
  }

  return (
    <div className="border-line bg-bg mt-3 rounded-xl border p-4">
      <div className="grid gap-3 sm:grid-cols-4">
        <div>
          <Label htmlFor="rate-from">Applies from</Label>
          <Input
            id="rate-from"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rate-pct">Commission %</Label>
          <Input
            id="rate-pct"
            type="number"
            min="0"
            max="100"
            step="0.01"
            value={pct}
            onChange={(e) => setPct(e.target.value)}
            placeholder="12.5"
            className="font-mono"
          />
        </div>
        <div>
          <Label htmlFor="rate-fee">Fee per order (BHD)</Label>
          <Input
            id="rate-fee"
            type="number"
            min="0"
            step="0.001"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
            className="font-mono"
          />
        </div>
        <div>
          <Label htmlFor="rate-note">Note</Label>
          <Input
            id="rate-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="optional"
          />
        </div>
      </div>
      <p className="text-ink-3 mt-2 text-xs">
        Adding this changes nothing that has already been accrued. Past days keep
        the commission they were charged until you run a correction below and see
        what it would move.
      </p>
      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-3 rounded-xl px-4 py-2.5 text-sm">
          {error}
        </div>
      )}
      <div className="mt-3 flex gap-2">
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? "Saving..." : "Save rate"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setOpen(false)}
          disabled={saving}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Recompute({ platform }: { platform: DeliveryPlatform }) {
  const router = useRouter();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<CommissionRecomputePreview | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Any change to the dates invalidates the preview. An Apply button sitting
  // beside figures from a different period is how the wrong period gets
  // corrected.
  function setDates(nextFrom: string, nextTo: string) {
    setFrom(nextFrom);
    setTo(nextTo);
    setPreview(null);
  }

  async function run(method: "POST" | "PUT") {
    setError(null);
    if (!from || !to) {
      setError("Pick the period to check.");
      return;
    }
    setBusy(true);
    const res = await fetch("/api/delivery/recompute", {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        platformId: platform.id,
        periodFrom: from,
        periodTo: to,
        note: note.trim() || undefined,
      }),
    });
    setBusy(false);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(typeof data.error === "string" ? data.error : "Failed");
      return;
    }
    if (method === "POST") {
      setPreview(data as CommissionRecomputePreview);
    } else {
      setPreview(null);
      router.refresh();
    }
  }

  return (
    <div className="border-line-2 mt-5 border-t pt-4">
      <h3 className="text-[15px] font-bold">Correct past commission</h3>
      <p className="text-ink-3 mt-1 mb-3 text-sm">
        Re-accrues {platform.name}&apos;s commission for a period from the rates
        above. Days whose money has already arrived are never touched.
      </p>

      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <Label htmlFor="rc-from">From</Label>
          <Input
            id="rc-from"
            type="date"
            value={from}
            max={to || undefined}
            onChange={(e) => setDates(e.target.value, to)}
          />
        </div>
        <div>
          <Label htmlFor="rc-to">To</Label>
          <Input
            id="rc-to"
            type="date"
            value={to}
            min={from || undefined}
            onChange={(e) => setDates(from, e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rc-note">Why</Label>
          <Input
            id="rc-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. rate change was missed"
          />
        </div>
      </div>

      {error && (
        <div className="bg-rush-red-bg text-rush-red mt-3 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => run("POST")} disabled={busy}>
          {busy ? "Working..." : "Preview"}
        </Button>
        {preview && preview.days.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => run("PUT")}
            disabled={busy}
          >
            Apply to {preview.days.length} day
            {preview.days.length === 1 ? "" : "s"}
          </Button>
        )}
      </div>

      {preview && <PreviewBody preview={preview} />}
    </div>
  );
}

function PreviewBody({ preview }: { preview: CommissionRecomputePreview }) {
  return (
    <div className="mt-4">
      {preview.days.length === 0 ? (
        <p className="text-ink-2 text-sm">
          Every day in that period already matches its rate. Nothing to change.
        </p>
      ) : (
        <>
          <div className="mb-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Tile label="Days affected" text={String(preview.days.length)} />
            <Tile
              label="Commission change"
              text={`${preview.deltaFils > 0 ? "+" : ""}${formatFils(preview.deltaFils)}`}
              color={preview.deltaFils > 0 ? "text-rush-red" : "text-rush-green"}
            />
            <Tile
              label="Net profit"
              text={`${preview.netProfitDeltaFils > 0 ? "+" : ""}${formatFils(preview.netProfitDeltaFils)}`}
              color={
                preview.netProfitDeltaFils < 0
                  ? "text-rush-red"
                  : "text-rush-green"
              }
            />
          </div>

          <div className="border-line overflow-x-auto rounded-xl border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-line-2 text-ink-3 border-b text-left text-xs">
                  <th className="px-3 py-2 font-semibold">Day</th>
                  <th className="px-3 py-2 text-right font-semibold">Gross</th>
                  <th className="px-3 py-2 text-right font-semibold">Orders</th>
                  <th className="px-3 py-2 text-right font-semibold">Rate</th>
                  <th className="px-3 py-2 text-right font-semibold">
                    Charged
                  </th>
                  <th className="px-3 py-2 text-right font-semibold">
                    Should be
                  </th>
                  <th className="px-3 py-2 text-right font-semibold">Change</th>
                </tr>
              </thead>
              <tbody>
                {preview.days.map((d) => (
                  <tr
                    key={d.settlementId}
                    className="border-line-2 border-b last:border-0"
                  >
                    <td className="px-3 py-2 font-mono">{d.salesDate}</td>
                    <td className="px-3 py-2 text-right font-mono">
                      {formatFils(d.grossFils)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono">
                      {d.orders}
                    </td>
                    <td className="text-ink-3 px-3 py-2 text-right font-mono text-xs">
                      {bpsToPct(d.commissionBps)}%
                      {d.fixedFeeFils > 0 && ` + ${formatFils(d.fixedFeeFils)}`}
                    </td>
                    <td className="px-3 py-2 text-right font-mono">
                      {d.beforeFils === null ? (
                        <span className="text-ink-3 italic">not recorded</span>
                      ) : (
                        formatFils(d.beforeFils)
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-mono font-bold">
                      {formatFils(d.afterFils)}
                    </td>
                    <td
                      className={`px-3 py-2 text-right font-mono ${
                        d.deltaFils > 0 ? "text-rush-red" : "text-rush-green"
                      }`}
                    >
                      {d.deltaFils > 0 ? "+" : ""}
                      {formatFils(d.deltaFils)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {preview.missingRateDates.length > 0 && (
        <div className="bg-rush-amber-bg mt-3 rounded-xl px-4 py-3 text-sm">
          <strong className="font-semibold">
            No rate on record for {preview.missingRateDates.length} day
            {preview.missingRateDates.length === 1 ? "" : "s"}
          </strong>
          <p className="text-ink-2 mt-1">
            {preview.missingRateDates.slice(0, 6).join(", ")}
            {preview.missingRateDates.length > 6 && " …"}. Add the rate that
            applied from the earliest of those dates. Applying while any day has
            no rate is refused — charging it 0% would quietly wipe its
            commission, which is what happened when Keeta and Beanz were seeded
            at 0%.
          </p>
        </div>
      )}

      {preview.reconciledDates.length > 0 && (
        <p className="text-ink-3 mt-3 text-xs">
          {preview.reconciledDates.length} day
          {preview.reconciledDates.length === 1 ? "" : "s"} in this period have
          already been reconciled and are left alone: the money has arrived, and
          changing what was expected afterwards would put the ledger at odds with
          the bank.
        </p>
      )}
    </div>
  );
}

function RecomputeHistory({
  recomputes,
}: {
  recomputes: CommissionRecompute[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function reverse(id: string) {
    setError(null);
    setBusy(id);
    const res = await fetch(`/api/delivery/recompute?id=${id}`, {
      method: "DELETE",
    });
    setBusy(null);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed");
      return;
    }
    router.refresh();
  }

  if (recomputes.length === 0) return null;

  return (
    <div className="border-line-2 mt-5 border-t pt-4">
      <h3 className="mb-2 text-[15px] font-bold">Corrections made</h3>
      {error && (
        <div className="bg-rush-red-bg text-rush-red mb-3 rounded-xl px-4 py-3 text-sm">
          {error}
        </div>
      )}
      <div className="flex flex-col gap-2">
        {recomputes.map((r) => (
          <div
            key={r.id}
            className="border-line flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-sm"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 font-semibold">
                {r.periodFrom} → {r.periodTo}
                {r.status === "reversed" && (
                  <Badge variant="default">Reversed</Badge>
                )}
              </div>
              <div className="text-ink-3 text-xs">
                {r.dayCount} day{r.dayCount === 1 ? "" : "s"} ·{" "}
                <span
                  className={
                    r.deltaFils > 0 ? "text-rush-red" : "text-rush-green"
                  }
                >
                  {r.deltaFils > 0 ? "+" : ""}
                  {formatFils(r.deltaFils)} commission
                </span>
                {r.note && ` · ${r.note}`}
              </div>
            </div>
            {r.status === "applied" && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => reverse(r.id)}
                disabled={busy === r.id}
              >
                <RotateCcw size={14} className="mr-1" />
                {busy === r.id ? "Reversing..." : "Reverse"}
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Tile({
  label,
  text,
  color = "text-ink",
}: {
  label: string;
  text: string;
  color?: string;
}) {
  return (
    <div className="border-line bg-bg rounded-xl border px-3 py-2.5">
      <div className="text-ink-3 text-[11px] font-semibold uppercase">
        {label}
      </div>
      <div className={`mt-0.5 font-mono text-base font-bold ${color}`}>
        {text}
      </div>
    </div>
  );
}
