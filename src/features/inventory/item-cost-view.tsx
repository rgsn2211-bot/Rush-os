import Link from "next/link";
import type { ItemCostReport } from "@/services/item-cost-report";
import { formatFils, formatFilsRate } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";

const TH = "text-ink-3 px-4 py-2.5 text-left text-xs font-semibold uppercase";
const TD = "px-4 py-2.5 text-sm";

/** A quantity shown in the unit the owner counts in, lightly rounded. */
function inStockUnits(
  qtyBase: number,
  basePerStock: number,
  stockUnit: string,
): string {
  const v = qtyBase / (basePerStock || 1);
  return `${Math.round(v * 100) / 100} ${stockUnit}`;
}

/**
 * What each item cost over the selected period, and how that cost split
 * between being sold and being lost.
 *
 * Deliberately separate from the reorder/stock-out section, which is always
 * measured from today — a stock-out prediction computed from a past window
 * would be meaningless.
 */
export function ItemCostView({ report }: { report: ItemCostReport }) {
  if (report.lines.length === 0) {
    return (
      <EmptyState message="Nothing was consumed in this period. Once POS files are imported, or waste and counts approved, each item's cost shows up here." />
    );
  }

  return (
    <Card>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[42rem]">
          <thead className="border-line-2 border-b">
            <tr>
              <th className={TH}>Item</th>
              <th className={`${TH} text-right`}>Used</th>
              <th className={`${TH} text-right`}>Avg cost</th>
              <th className={`${TH} text-right`}>Sold</th>
              <th className={`${TH} text-right`}>Lost</th>
              <th className={`${TH} text-right`}>Total cost</th>
              <th className={`${TH} text-right`}>Share</th>
            </tr>
          </thead>
          <tbody>
            {report.lines.map((l) => (
              <tr key={l.inventoryItemId} className="border-line-2 border-b last:border-b-0">
                <td className={TD}>
                  <Link
                    href={`/owner/losses/${l.inventoryItemId}?from=${report.fromInclusive}&to=${report.toInclusive}`}
                    className="font-semibold hover:underline"
                  >
                    {l.name}
                  </Link>
                  {l.highWaste && (
                    <Badge className="ml-2" variant="red">
                      {l.mix.wasteRatePct.toFixed(0)}% waste
                    </Badge>
                  )}
                  {l.adjustmentsFils !== 0 && (
                    <span className="text-ink-3 ml-2 text-xs">
                      incl. {l.adjustmentsFils > 0 ? "+" : "−"}
                      {formatFils(Math.abs(l.adjustmentsFils))} adjusted
                    </span>
                  )}
                </td>
                <td className={`${TD} text-ink-2 text-right font-mono`}>
                  {inStockUnits(l.qtyBase, l.basePerStock, l.stockUnit)}
                </td>
                <td className={`${TD} text-ink-2 text-right font-mono`}>
                  {l.avgUnitCostFils > 0
                    ? `${formatFilsRate(l.avgUnitCostFils)}/${l.baseUnit}`
                    : "—"}
                </td>
                <td className={`${TD} text-ink-2 text-right font-mono`}>
                  {formatFils(l.mix.sold)}
                </td>
                <td className={`${TD} text-right font-mono`}>
                  {l.mix.wasted + l.mix.shrinkage > 0 ? (
                    <span className="text-rush-red">
                      {formatFils(l.mix.wasted + l.mix.shrinkage)}
                    </span>
                  ) : (
                    <span className="text-ink-3">—</span>
                  )}
                </td>
                <td className={`${TD} text-right font-mono font-semibold`}>
                  {formatFils(l.cogsFils)}
                </td>
                <td className={`${TD} text-ink-2 text-right font-mono`}>
                  {l.sharePct.toFixed(1)}%
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="bg-bg border-line-2 border-t">
              <td className={`${TD} font-bold`}>Total</td>
              <td colSpan={4} />
              <td className={`${TD} text-right font-mono font-bold`}>
                {formatFils(report.totalFils)} BHD
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>

      {report.unattributedAdjustmentsFils !== 0 && (
        <p className="text-ink-3 border-line-2 border-t px-4 py-3 text-xs">
          Plus {formatFils(Math.abs(report.unattributedAdjustmentsFils))} BHD of
          manual COGS adjustments not tied to a single item — these show on the
          Profit report but are not split across the rows above.
        </p>
      )}
    </Card>
  );
}
