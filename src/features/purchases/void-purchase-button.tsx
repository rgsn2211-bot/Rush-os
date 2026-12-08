"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  useCountImpactGuard,
  CountImpactNotice,
} from "@/features/inventory-count/count-impact-notice";

interface VoidPurchaseButtonProps {
  purchaseId: string;
}

export function VoidPurchaseButton({ purchaseId }: VoidPurchaseButtonProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /*
   * A pending delivery can be the one an approved count was measured against,
   * in which case voiding it leaves that count's stock wrong. The guard shows
   * the owner which counts, and offers to re-run them afterwards.
   */
  const guard = useCountImpactGuard();

  async function handleVoid() {
    setLoading(true);
    setError(null);

    const outcome = await guard.attempt((confirmed) =>
      fetch(
        `/api/purchases/${purchaseId}` +
          (confirmed ? "?confirmCountImpact=true" : ""),
        { method: "DELETE" },
      ),
    );
    setLoading(false);

    if (outcome === "failed") {
      setError("Failed to void purchase");
      return;
    }
    // "review" keeps the owner here to read the warning; "reconcile" keeps them
    // here to re-run the counts. Only a clean void leaves the page.
    if (outcome === "done") {
      router.push("/owner/purchases");
      router.refresh();
    }
  }

  if (guard.phase !== "clear") {
    return (
      <CountImpactNotice
        guard={guard}
        actionLabel="Void it"
        onConfirm={handleVoid}
        onFinished={() => {
          router.push("/owner/purchases");
          router.refresh();
        }}
      />
    );
  }

  if (!confirming) {
    return (
      <Button variant="ghost" onClick={() => setConfirming(true)}>
        Void purchase
      </Button>
    );
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex gap-2">
        <Button variant="ghost" onClick={() => setConfirming(false)} disabled={loading}>
          Cancel
        </Button>
        <Button variant="danger" onClick={handleVoid} disabled={loading}>
          {loading ? "Voiding..." : "Confirm void"}
        </Button>
      </div>
      {error && <span className="text-rush-red text-xs">{error}</span>}
    </div>
  );
}
