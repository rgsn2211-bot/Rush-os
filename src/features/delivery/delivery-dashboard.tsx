"use client";

import { useState } from "react";
import type {
  CommissionRecompute,
  DeliveryPlatform,
  DeliveryPlatformRate,
} from "@/types/delivery";
import type { ReactNode } from "react";
import type {
  PlatformInvoice,
  Settlement,
  SettlementLedger,
} from "@/types/money";
import { formatFils } from "@/lib/calculations/currency";
import { PageHeader } from "@/components/ui/page-header";
import { RateHistoryPanel } from "@/features/delivery/rate-history-panel";
import { InvoicePanel } from "@/features/delivery/invoice-panel";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { PlatformForm } from "@/features/delivery/platform-form";
import { SettlementLedger as SettlementLedgerView } from "@/features/money/settlement-ledger";
import { Plus, Pencil } from "lucide-react";

interface Props {
  platforms: DeliveryPlatform[];
  settlements: Settlement[];
  ledgers: SettlementLedger[];
  /** Rendered on the tabs whose figures are period-scoped. */
  periodPicker: ReactNode;
  fromInclusive: string;
  toExclusive: string;
  ratesByPlatform: Record<string, DeliveryPlatformRate[]>;
  recomputes: CommissionRecompute[];
  invoices: PlatformInvoice[];
}

type Tab = "settings" | "report" | "settlement";

const TABS: { v: Tab; label: string }[] = [
  { v: "settings", label: "Settings" },
  { v: "report", label: "Report" },
  { v: "settlement", label: "Settlement" },
];

export function DeliveryDashboard({
  platforms,
  settlements,
  ledgers,
  periodPicker,
  fromInclusive,
  toExclusive,
  ratesByPlatform,
  recomputes,
  invoices,
}: Props) {
  const [tab, setTab] = useState<Tab>("settings");
  const [editing, setEditing] = useState<DeliveryPlatform | null>(null);
  const [adding, setAdding] = useState(false);

  if (adding) return <PlatformForm platform={null} onDone={() => setAdding(false)} />;
  if (editing)
    return <PlatformForm platform={editing} onDone={() => setEditing(null)} />;

  return (
    <div>
      <PageHeader
        title="Delivery Apps"
        subtitle="Platform commissions and settlements"
      />

      <div className="border-line mb-6 flex gap-1 overflow-x-auto border-b">
        {TABS.map((t) => (
          <button
            key={t.v}
            onClick={() => setTab(t.v)}
            className={`-mb-px whitespace-nowrap border-b-2 px-4 py-2.5 text-sm font-semibold transition-colors ${
              tab === t.v
                ? "border-navy text-navy"
                : "text-ink-3 hover:text-ink border-transparent"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "settings" && (
        <>
          <Settings
            platforms={platforms}
            onAdd={() => setAdding(true)}
            onEdit={setEditing}
          />
          <RateHistoryPanel
            platforms={platforms}
            ratesByPlatform={ratesByPlatform}
            recomputes={recomputes}
          />
        </>
      )}
      {tab === "report" && (
        <>
          <div className="mb-4">{periodPicker}</div>
          <Report
            settlements={settlements}
            ledgers={ledgers}
            fromInclusive={fromInclusive}
            toExclusive={toExclusive}
          />
        </>
      )}
      {tab === "settlement" && (
        <>
          <div className="mb-4">{periodPicker}</div>
          <SettlementLedgerView channel="delivery" ledgers={ledgers} />
          <InvoicePanel platforms={platforms} invoices={invoices} />
        </>
      )}
    </div>
  );
}

function Settings({
  platforms,
  onAdd,
  onEdit,
}: {
  platforms: DeliveryPlatform[];
  onAdd: () => void;
  onEdit: (p: DeliveryPlatform) => void;
}) {
  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <p className="text-ink-3 text-sm">
          Commission % + fixed fee per order, per platform. These drive the
          expected payout calculated at end-of-day.
        </p>
        <Button size="sm" onClick={onAdd}>
          <Plus size={15} className="mr-1" />
          Add Platform
        </Button>
      </div>

      {platforms.length === 0 ? (
        <EmptyState message="No platforms yet." />
      ) : (
        <Card className="p-0">
          {platforms.map((p, i) => (
            <div
              key={p.id}
              className={`flex items-center gap-4 px-5 py-4 ${
                i > 0 ? "border-line-2 border-t" : ""
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[15px] font-bold">{p.name}</span>
                  {p.active ? (
                    <Badge variant="green">Active</Badge>
                  ) : (
                    <Badge variant="default">Inactive</Badge>
                  )}
                </div>
                <div className="text-ink-3 text-[13px]">
                  {(p.commissionBps / 100).toFixed(p.commissionBps % 100 ? 1 : 0)}
                  % commission · {formatFils(p.fixedFeeFils)} BHD / order
                </div>
              </div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onEdit(p)}
              >
                <Pencil size={14} className="mr-1" />
                Edit
              </Button>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

interface PlatformAgg {
  platform: string;
  grossFils: number;
  commissionFils: number;
  expectedFils: number;
  receivedFils: number;
  stillOwedFils: number;
}

/**
 * Per-platform delivery figures for the selected period.
 *
 * Three of these columns are the period's own trading — gross, commission and
 * net expected, from the days whose sales fall inside it. Two are not: money
 * received and money still owed come from the channel's ledger, because a
 * payout arrives as a lump sum that maps to no single sales day.
 *
 * The column that used to read "Received" counted `actual_fils` on the per-day
 * settlement rows. 556 of 557 of those are still pending — receipts are entered
 * through the payout path — so it showed 0.000 beside a lifetime Pending figure
 * and read as a platform that had never paid anything. It now reads the ledger,
 * which is where the receipts actually are.
 */
function Report({
  settlements,
  ledgers,
  fromInclusive,
  toExclusive,
}: {
  settlements: Settlement[];
  ledgers: SettlementLedger[];
  fromInclusive: string;
  toExclusive: string;
}) {
  const byPlatform = new Map<string, PlatformAgg>();
  const ensure = (key: string) => {
    let agg = byPlatform.get(key);
    if (!agg) {
      agg = {
        platform: key,
        grossFils: 0,
        commissionFils: 0,
        expectedFils: 0,
        receivedFils: 0,
        stillOwedFils: 0,
      };
      byPlatform.set(key, agg);
    }
    return agg;
  };

  for (const s of settlements) {
    if (s.salesDate < fromInclusive || s.salesDate >= toExclusive) continue;
    const agg = ensure(s.platform ?? "Delivery");
    agg.grossFils += s.grossFils ?? 0;
    agg.commissionFils += s.accruedFeeFils ?? 0;
    agg.expectedFils += s.expectedFils;
  }

  for (const l of ledgers) {
    const agg = ensure(l.platform ?? "Delivery");
    agg.receivedFils = l.periodReceivedFils;
    agg.stillOwedFils = l.stillOwedFils;
  }

  const rows = [...byPlatform.values()].sort((a, b) => b.grossFils - a.grossFils);

  if (rows.length === 0) {
    return (
      <EmptyState message="No delivery sales yet. Figures appear here after you approve daily closings with delivery sales." />
    );
  }

  return (
    <div>
      <p className="text-ink-3 mb-4 text-sm">
        Gross, commission and net expected are this period&apos;s approved days.
        Received is what arrived in the period. Still owed is the running
        balance at the end of it, which includes earlier months — a platform
        does not stop owing you because you changed the dates.
      </p>
      <Card className="overflow-x-auto p-0">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-line-2 text-ink-3 border-b text-left text-xs">
              <th className="px-4 py-3 font-semibold">Platform</th>
              <th className="px-4 py-3 text-right font-semibold">Gross</th>
              <th className="px-4 py-3 text-right font-semibold">Commission</th>
              <th className="px-4 py-3 text-right font-semibold">Net expected</th>
              <th className="px-4 py-3 text-right font-semibold">Received</th>
              <th className="px-4 py-3 text-right font-semibold">Still owed</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.platform} className="border-line-2 border-b last:border-0">
                <td className="px-4 py-3 font-semibold">{r.platform}</td>
                <td className="px-4 py-3 text-right font-mono">
                  {formatFils(r.grossFils)}
                </td>
                <td className="text-rush-red px-4 py-3 text-right font-mono">
                  {formatFils(r.commissionFils)}
                </td>
                <td className="px-4 py-3 text-right font-mono font-bold">
                  {formatFils(r.expectedFils)}
                </td>
                <td className="text-rush-green px-4 py-3 text-right font-mono">
                  {formatFils(r.receivedFils)}
                </td>
                <td
                  className={`px-4 py-3 text-right font-mono ${
                    r.stillOwedFils < 0 ? "text-rush-red" : "text-ink-2"
                  }`}
                >
                  {formatFils(r.stillOwedFils)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
