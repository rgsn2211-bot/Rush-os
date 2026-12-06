import Link from "next/link";
import { TrendingUp } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { resolvePeriod } from "@/lib/dates";
import { getProfitReport } from "@/services/profit";
import { getCashBridge } from "@/services/cash-bridge";
import { PageHeader } from "@/components/ui/page-header";
import { PeriodPicker } from "@/components/ui/period-picker";
import { ProfitReportView } from "@/features/profit/profit-report-view";

export default async function ProfitPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const { from, to } = await searchParams;
  const period = resolvePeriod(from, to);
  const report = await getProfitReport(db, period);
  // Reuses the report rather than recomputing it — see getCashBridge.
  const bridge = await getCashBridge(db, period, report);

  return (
    <div>
      <PageHeader
        title="Profit Reports"
        subtitle="Revenue, COGS, expenses and net profit for any period"
      />
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <PeriodPicker
          fromInclusive={period.fromInclusive}
          toInclusive={period.toInclusive}
        />
        <Link
          href="/owner/profit/trend"
          className="text-ink-2 inline-flex items-center gap-1.5 text-sm hover:underline"
        >
          <TrendingUp size={16} />
          Month by month
        </Link>
      </div>
      <ProfitReportView report={report} bridge={bridge} />
    </div>
  );
}
