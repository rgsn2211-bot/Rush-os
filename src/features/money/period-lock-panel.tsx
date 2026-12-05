"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { PeriodLockState } from "@/types/money";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Lock, LockOpen } from "lucide-react";

/**
 * Close the books through a date, so a closed month cannot silently move.
 *
 * It lives at the end of the reconciliation page because that is the order the
 * work happens in: check the month against the statement, then close it. The
 * lock covers every account and every ledger, not the account being reconciled,
 * and the copy says so.
 */
export function PeriodLockPanel({ state }: { state: PeriodLockState }) {
  const router = useRouter();
  const [through, setThrough] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function send(lockedThrough: string | null) {
    setError(null);
    setSaving(true);
    const res = await fetch("/api/money/period-lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lockedThrough,
        note: note.trim() || undefined,
      }),
    });
    setSaving(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(typeof data.error === "string" ? data.error : "Failed to save");
      return;
    }
    setThrough("");
    setNote("");
    setConfirmOpen(false);
    router.refresh();
  }

  return (
    <Card className="mt-6">
      <CardContent>
        <div className="mb-1 flex items-center gap-2">
          {state.lockedThrough ? (
            <Lock size={17} className="text-navy" />
          ) : (
            <LockOpen size={17} className="text-ink-3" />
          )}
          <span className="text-ink text-[15px] font-bold">
            Closing the books
          </span>
        </div>
        <p className="text-ink-3 mb-4 text-xs leading-relaxed">
          {state.lockedThrough ? (
            <>
              Everything up to and including{" "}
              <strong className="text-ink">{state.lockedThrough}</strong> is
              closed. Nothing dated on or before it can be added, changed or
              deleted — in any account, in sales, in stock usage or in expenses
              — until you re-open it.
            </>
          ) : (
            <>
              No period is closed yet, so a figure in any past month can still
              change: a backdated payment, an edited expense, a corrected count,
              a recomputed commission. Closing a month you have checked stops it
              moving without you.
            </>
          )}
        </p>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor="lock-through">Close everything up to</Label>
            <Input
              id="lock-through"
              type="date"
              value={through}
              onChange={(e) => setThrough(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="lock-note">Note (optional)</Label>
            <Input
              id="lock-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. September reconciled and closed"
            />
          </div>
        </div>

        {error && (
          <div className="bg-rush-red-bg text-rush-red mt-4 rounded-xl px-4 py-3 text-sm">
            {error}
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-3">
          <Button
            size="sm"
            onClick={() => send(through)}
            disabled={saving || through === ""}
          >
            <Lock size={15} className="mr-1.5" />
            {saving ? "Saving..." : "Close through this date"}
          </Button>
          {state.lockedThrough && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => (confirmOpen ? send(null) : setConfirmOpen(true))}
              disabled={saving}
            >
              <LockOpen size={15} className="mr-1.5" />
              {confirmOpen ? "Yes, re-open everything" : "Re-open everything"}
            </Button>
          )}
        </div>

        {/*
          Re-opening is how a genuine error in a closed month gets fixed, so it
          must stay available — but it is also how a closed month starts moving
          again, so it asks once. The record of what was closed survives either
          way: re-opening adds a record, it does not remove one.
        */}
        {confirmOpen && (
          <p className="text-ink-2 mt-2 text-xs leading-relaxed">
            Every month becomes editable again. To correct one month, close the
            books through the end of the month before it instead — that re-opens
            only what you need.
          </p>
        )}

        {state.history.length > 0 && (
          <div className="border-line-2 mt-5 border-t pt-4">
            <div className="text-ink-3 mb-2 text-xs font-bold tracking-wider uppercase">
              History
            </div>
            <div className="divide-line-2 divide-y">
              {state.history.slice(0, 8).map((h, i) => (
                <div
                  key={h.id}
                  className="flex items-center gap-3 py-2 text-[13px]"
                >
                  {i === 0 && <Badge variant="navy">Now</Badge>}
                  <span className="text-ink font-semibold">
                    {h.lockedThrough
                      ? `Closed through ${h.lockedThrough}`
                      : "Re-opened everything"}
                  </span>
                  {h.note && (
                    <span className="text-ink-3 min-w-0 flex-1 truncate">
                      {h.note}
                    </span>
                  )}
                  <span className="text-ink-3 ml-auto shrink-0 text-[12px]">
                    {h.createdAt.slice(0, 10)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
