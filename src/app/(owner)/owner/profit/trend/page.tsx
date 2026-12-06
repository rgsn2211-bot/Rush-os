import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import {
  getTrend,
  DEFAULT_TREND_MONTHS,
  MAX_TREND_MONTHS,
} from "@/services/trend";
import { PageHeader } from "@/components/ui/page-header";
import { TrendView } from "@/features/profit/trend-view";

/**
 * A page of its own rather than a panel on the Profit report.
 *
 * The trend runs a full profit report per month so its figures match the page
 * it links to exactly (see `getTrend`). That is the right trade for accuracy,
 * and the wrong one to pay on every Profit page load for a panel the owner
 * looks at occasionally.
 */
export default async function ProfitTrendPage({
  searchParams,
}: {
  searchParams: Promise<{ months?: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const { months } = await searchParams;
  const asked = Number(months);
  const count =
    Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_TREND_MONTHS;
  const trend = await getTrend(db, count);

  const options = [3, 6, 12].filter((n) => n <= MAX_TREND_MONTHS);

  return (
    <div>
      <PageHeader
        title="Month by month"
        subtitle="How revenue and profit have moved, and what each month needed to break even"
      />

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/owner/profit"
          className="text-ink-2 inline-flex items-center gap-1.5 text-sm hover:underline"
        >
          <ArrowLeft size={16} />
          Back to Profit Reports
        </Link>
        <div className="flex items-center gap-1.5">
          {options.map((n) => (
            <Link
              key={n}
              href={`/owner/profit/trend?months=${n}`}
              className={`border-line rounded-lg border px-3 py-1.5 text-sm ${
                n === Math.min(count, MAX_TREND_MONTHS)
                  ? "bg-navy font-semibold text-white"
                  : "text-ink-2 hover:bg-bg"
              }`}
            >
              {n} months
            </Link>
          ))}
        </div>
      </div>

      <TrendView trend={trend} />
    </div>
  );
}
