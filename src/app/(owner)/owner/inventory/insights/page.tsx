import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { resolvePeriod } from "@/lib/dates";
import { getInventoryInsights } from "@/services/inventory-insights";
import { getItemCostReport } from "@/services/item-cost-report";
import { PageHeader } from "@/components/ui/page-header";
import { PeriodPicker } from "@/components/ui/period-picker";
import { InsightsView } from "@/features/inventory/insights-view";
import { ItemCostView } from "@/features/inventory/item-cost-view";

export default async function InventoryInsightsPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const { from, to } = await searchParams;
  const period = resolvePeriod(from, to);

  // Two different questions, so two different time frames. Cost is "what did
  // this month look like"; reordering is "what do I need to buy now", which
  // only ever means measured from today.
  const [insights, costs] = await Promise.all([
    getInventoryInsights(db),
    getItemCostReport(db, period),
  ]);

  return (
    <div>
      <PageHeader
        title="Inventory Insights"
        subtitle="What each item cost, plus stock-out predictions and reorder suggestions"
      />

      <section>
        <h2 className="text-ink mb-1 text-base font-bold">
          Cost for the selected period
        </h2>
        <p className="text-ink-3 mb-3 text-sm">
          What each item cost between {period.fromInclusive} and{" "}
          {period.toInclusive}, and how much of that was sold rather than lost.
        </p>
        <div className="mb-4">
          <PeriodPicker
            fromInclusive={period.fromInclusive}
            toInclusive={period.toInclusive}
          />
        </div>
        <ItemCostView report={costs} />
      </section>

      <section className="mt-8">
        <h2 className="text-ink mb-1 text-base font-bold">
          Reorder &amp; stock-out
        </h2>
        <p className="text-ink-3 mb-3 text-sm">
          Always measured from today, whatever period is selected above — a
          prediction from a past window would not tell you what to buy.
        </p>
        <InsightsView insights={insights} />
      </section>
    </div>
  );
}
