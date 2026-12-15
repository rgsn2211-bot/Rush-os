"use client";

import { useState } from "react";
import { AlertTriangle, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatFils } from "@/lib/calculations/currency";
import type {
  CountImpact,
  ReceiptOrderConflict,
} from "@/services/count-impact";

/**
 * The warning, the confirmation and the remedy for a change to a pending
 * delivery or waste entry that an approved stock count was measured against.
 *
 * Why it has to be three steps and not one: the count cannot be re-run until
 * the change has been made, because re-running measures it against the books as
 * they then stand. So the owner sees what the change does, decides, and only
 * then is offered the re-run. Between the second and third step the stock IS
 * wrong, which is why the panel says so in those words and does not go away by
 * itself.
 */

type Phase =
  /** Nothing in the way. */
  | "clear"
  /** The owner has been shown the affected counts and has not decided yet. */
  | "review"
  /** The change is made; the counts still need re-running. */
  | "reconcile";

export type GuardOutcome = "done" | "review" | "reconcile" | "failed";

export interface CountImpactGuard {
  phase: Phase;
  impact: CountImpact | null;
  error: string | null;
  busy: boolean;
  /**
   * Send the change. The first call asks for it plainly; if the server answers
   * 409 with affected counts, they are kept and the next call confirms.
   */
  attempt: (
    request: (confirmed: boolean) => Promise<Response>,
  ) => Promise<GuardOutcome>;
  reset: () => void;
}

/**
 * @param describeError turns a failure body's `error` into a line for the
 * owner. Pass one where the endpoint answers with a Zod issue tree rather than
 * a sentence (`firstValidationMessage` reads those).
 */
export function useCountImpactGuard(
  describeError: (raw: unknown) => string = (raw) =>
    typeof raw === "string" ? raw : "That did not work",
): CountImpactGuard {
  const [phase, setPhase] = useState<Phase>("clear");
  const [impact, setImpact] = useState<CountImpact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function attempt(
    request: (confirmed: boolean) => Promise<Response>,
  ): Promise<GuardOutcome> {
    setBusy(true);
    setError(null);
    try {
      // Only a second attempt counts as confirmation — the owner cannot
      // confirm something they have not been shown.
      const confirmed = phase === "review";
      const res = await request(confirmed);

      if (res.status === 409) {
        const body = await res.json().catch(() => null);
        if (body?.countImpact) {
          setImpact(body.countImpact as CountImpact);
          setPhase("review");
          return "review";
        }
      }

      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setError(describeError(body?.error));
        return "failed";
      }

      if (confirmed) {
        // The change is in. The books are now out by what the panel showed,
        // until each count is re-run.
        setPhase("reconcile");
        return "reconcile";
      }
      return "done";
    } finally {
      setBusy(false);
    }
  }

  return {
    phase,
    impact,
    error,
    busy,
    attempt,
    reset: () => {
      setPhase("clear");
      setImpact(null);
      setError(null);
    },
  };
}

interface CountImpactNoticeProps {
  guard: CountImpactGuard;
  /** What the owner is about to do, e.g. "Void this purchase". */
  actionLabel: string;
  /** Called when the owner goes ahead; re-send the same request. */
  onConfirm: () => void;
  /** Called when every affected count has been re-run, or the owner is done. */
  onFinished: () => void;
}

export function CountImpactNotice({
  guard,
  actionLabel,
  onConfirm,
  onFinished,
}: CountImpactNoticeProps) {
  if (guard.phase === "clear" || !guard.impact) {
    return guard.error ? (
      <span className="text-rush-red text-xs">{guard.error}</span>
    ) : null;
  }

  const { impact } = guard;
  const noun = impact.kind === "purchase" ? "delivery" : "waste entry";
  const conflicts = impact.orderConflicts;
  /*
   * Two different things can be wrong, and a change can trip either or both.
   *
   * `counts` are counts whose STOCK the change puts out: they folded this
   * pending record into what they expected to find, so moving it leaves the
   * shelf wrong until each is re-run.
   *
   * `orderConflicts` are counts whose stock may be perfectly fine but whose
   * SAVED ANSWER about this delivery no longer matches the times recorded
   * either side of it. Nothing is automatically right or wrong there — the
   * owner decides whether the judgement or the clock is the better evidence —
   * so it is shown, never resolved silently.
   */
  const stockAffected = impact.counts.length > 0;

  return (
    <div className="bg-rush-amber-bg flex gap-3 rounded-xl px-4 py-3 text-left">
      <AlertTriangle size={18} className="text-rush-amber mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1 text-sm">
        {guard.phase === "review" ? (
          <div className="text-ink font-semibold">
            {stockAffected
              ? impact.counts.length === 1
                ? "An approved stock count counted this " + noun
                : `${impact.counts.length} approved stock counts counted this ${noun}`
              : conflicts.length === 1
                ? "An approved count holds a saved answer about this delivery"
                : `${conflicts.length} approved counts hold a saved answer about this delivery`}
          </div>
        ) : (
          <div className="text-ink font-semibold">
            {stockAffected
              ? `Stock is now wrong on ${
                  impact.counts.length === 1 ? "one count" : `${impact.counts.length} counts`
                } — re-run each one`
              : "Review the saved delivery-order answers"}
          </div>
        )}

        {stockAffected && (
          <p className="text-ink-2 mt-1 text-xs leading-relaxed">
            {guard.phase === "review" ? (
              <>
                The {noun} was still waiting for approval when the shelf was
                counted, so the count expected it and set stock on the
                assumption it would land. {actionLabel} and the count&apos;s
                stock will be wrong until the count is re-run against the
                corrected books.
              </>
            ) : (
              <>
                Re-running keeps every counted number and measures it again
                against the books as they now stand. Nothing else about the
                count changes.
              </>
            )}
          </p>
        )}

        {stockAffected && (
          <ul className="mt-3 space-y-2">
            {impact.counts.map((count) => (
              <CountRow
                key={count.countId}
                count={count}
                phase={guard.phase}
              />
            ))}
          </ul>
        )}

        {conflicts.length > 0 && (
          <>
            <p className="text-ink-2 mt-3 text-xs leading-relaxed">
              You answered, for {conflicts.length === 1 ? "this count" : "these counts"},
              whether this delivery was on the shelf when it was counted. That
              answer is saved and outranks the clock, because it is a judgement
              about two specific events — so a corrected time does not quietly
              overturn it. {actionLabel} and the two will disagree. Open the
              count to keep your answer, clear it so the recorded times decide,
              or give a different one.
            </p>
            <ul className="mt-2 space-y-2">
              {conflicts.map((c) => (
                <ConflictRow key={c.countId} conflict={c} />
              ))}
            </ul>
          </>
        )}

        {impact.anySameDay && guard.phase === "review" && (
          <p className="text-ink-2 mt-3 text-xs leading-relaxed">
            One line is dated on the count&apos;s own day. Where an arrival time
            was recorded on both sides, the order was worked out from the two
            times; otherwise the count treated the goods as already on the shelf
            unless you said otherwise. A count that left this line out needs
            nothing from you.
          </p>
        )}

        {guard.error && (
          <p className="text-rush-red mt-2 text-xs">{guard.error}</p>
        )}

        <div className="mt-3 flex flex-wrap gap-2">
          {guard.phase === "review" ? (
            <>
              <Button
                size="sm"
                variant="danger"
                onClick={onConfirm}
                disabled={guard.busy}
              >
                {guard.busy ? "Working..." : `${actionLabel} anyway`}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={guard.reset}
                disabled={guard.busy}
              >
                Leave it as it is
              </Button>
            </>
          ) : (
            <Button size="sm" variant="secondary" onClick={onFinished}>
              Done
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function CountRow({
  count,
  phase,
}: {
  count: CountImpact["counts"][number];
  phase: Phase;
}) {
  return (
    <li className="border-line rounded-lg border bg-card px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ink text-xs font-semibold">
          Count of {count.effectiveOn}
        </span>
        {phase === "reconcile" && <RerunButton countId={count.countId} />}
      </div>
      <ul className="text-ink-2 mt-1 space-y-0.5 text-xs">
        {count.lines.map((line) => (
          <li key={line.inventoryItemId}>
            {line.itemName}:{" "}
            <span className="font-mono">
              {line.correctionBaseQty > 0 ? "" : "+"}
              {Math.abs(line.correctionStockQty)} {line.stockUnit}
            </span>{" "}
            {line.correctionBaseQty > 0 ? "missing" : "too much"} on the shelf (
            <span className="font-mono">
              {formatFils(Math.abs(line.correctionValueFils))}
            </span>{" "}
            BHD)
            {line.sameDay && " — arrived on the count's own day"}
          </li>
        ))}
      </ul>
    </li>
  );
}

/**
 * One count whose saved ordering answer the change would contradict.
 *
 * No re-run button: re-running would simply re-apply the saved answer, which is
 * the thing in question. The owner is sent to the count, where the answer can
 * be kept, cleared or replaced and the figures previewed before anything is
 * booked.
 */
function ConflictRow({ conflict }: { conflict: ReceiptOrderConflict }) {
  const saidAfter = conflict.savedArrivedAfter;
  return (
    <li className="border-line bg-card rounded-lg border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ink text-xs font-semibold">
          Count of {conflict.countEffectiveOn}
        </span>
        <a
          href={`/owner/inventory-count/${conflict.countId}`}
          className="text-navy text-xs font-semibold hover:underline"
        >
          Open the count
        </a>
      </div>
      <p className="text-ink-2 mt-1 text-xs leading-relaxed">
        You said it arrived{" "}
        <span className="font-semibold">
          {saidAfter ? "after the count" : "before the count"}
        </span>
        .{" "}
        {conflict.noLongerSameDay
          ? "After this change it is no longer dated on the count's own day, so the dates settle the order on their own and the answer has nothing left to answer."
          : `The recorded times would say it arrived ${
              conflict.derivedArrivedAfter ? "after" : "before"
            } — the opposite.`}
      </p>
    </li>
  );
}

/** Re-run ONE count through the existing correction path. */
function RerunButton({ countId }: { countId: string }) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "failed">(
    "idle",
  );
  const [error, setError] = useState<string | null>(null);

  async function rerun() {
    setState("busy");
    setError(null);
    const res = await fetch(`/api/inventory-count/${countId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "rerun" }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(
        typeof body?.error === "string" ? body.error : "Could not re-run it",
      );
      setState("failed");
      return;
    }
    setState("done");
  }

  if (state === "done") {
    return (
      <span className="text-rush-green inline-flex items-center gap-1 text-xs font-semibold">
        <Check size={14} /> Re-run
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-2">
      {error && <span className="text-rush-red text-xs">{error}</span>}
      <Button
        size="sm"
        variant="secondary"
        onClick={rerun}
        disabled={state === "busy"}
      >
        {state === "busy" ? "Re-running..." : "Re-run this count"}
      </Button>
    </span>
  );
}
