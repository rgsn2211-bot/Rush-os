import { AlertTriangle, Info } from "lucide-react";
import { remedyFor, type CogsCoverage } from "@/lib/calculations/cogs-coverage";
import { formatFils } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";

/**
 * Says out loud that a day's revenue has no cost behind it.
 *
 * It sits above the P&L rollup because it changes how to read it: the revenue
 * of an uncovered day is in the total and its cost of sales is not, so gross
 * profit, net profit and every margin on the page are too high by that amount.
 * The report cannot show this any other way — the arithmetic is consistent,
 * it is the inputs that are incomplete.
 */
export function CoverageWarning({ coverage }: { coverage: CogsCoverage }) {
  const hasGap = coverage.days.length > 0;
  const hasOrphanCost = coverage.costWithoutRevenue.length > 0;
  if (!hasGap && !hasOrphanCost) return null;

  // Written as two whole sentences rather than stitched from plural fragments:
  // "1 day of sales have no cost behind them" and "those day' cost of sales"
  // are what stitching produced, and the owner reads this line at the moment
  // they are being told their profit is wrong.
  const one = coverage.days.length === 1;

  return (
    <Card className="p-0">
      {hasGap && (
        <div className="border-b border-amber-200 bg-amber-50 px-5 py-4">
          <div className="flex items-start gap-3">
            <AlertTriangle
              size={18}
              className="mt-0.5 shrink-0 text-amber-600"
            />
            <div>
              <h2 className="text-base font-bold">
                {one
                  ? "One day of sales has no cost behind it"
                  : `${coverage.days.length} days of sales have no cost behind them`}
              </h2>
              <p className="text-ink-2 mt-1 text-sm">
                <span className="font-mono font-semibold">
                  {formatFils(coverage.revenueAtRiskFils)} BHD
                </span>{" "}
                of revenue below was counted with no ingredients taken out of
                stock, so the profit figures are higher than the truth by{" "}
                {one
                  ? "that day's cost of sales. Fix the day listed"
                  : "those days' cost of sales. Fix the days listed"}{" "}
                and the report corrects itself.
              </p>
              <p className="text-ink-3 mt-1 text-xs">
                {coverage.daysWithCogs} of {coverage.approvedDays} closed days in
                this period are complete.
              </p>
            </div>
          </div>
        </div>
      )}

      {hasGap && (
        <div className="divide-line-2 flex flex-col divide-y">
          {coverage.days.map((d) => (
            <div
              key={d.date}
              className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <div className="flex items-baseline gap-3">
                <span className="font-mono text-sm font-semibold">
                  {d.date}
                </span>
                <span className="text-ink-3 text-xs">
                  {formatFils(d.netSalesFils)} BHD · {d.orders} order
                  {d.orders === 1 ? "" : "s"}
                </span>
              </div>
              <span className="text-ink-2 text-xs sm:max-w-[60%] sm:text-right">
                {remedyFor(d.problem)}
              </span>
            </div>
          ))}
        </div>
      )}

      {hasOrphanCost && (
        <div className="border-line-2 flex items-start gap-3 border-t px-5 py-3">
          <Info size={16} className="text-ink-3 mt-0.5 shrink-0" />
          <p className="text-ink-2 text-xs">
            {coverage.costWithoutRevenue.length === 1
              ? "One day has"
              : `${coverage.costWithoutRevenue.length} days have`}{" "}
            cost of sales but no approved closing (
            {coverage.costWithoutRevenue.map((d) => d.date).join(", ")}
            ). Profit is understated for{" "}
            {coverage.costWithoutRevenue.length === 1 ? "it" : "them"} until the
            closing is approved — usually it is still waiting in Owner Review.
          </p>
        </div>
      )}
    </Card>
  );
}
