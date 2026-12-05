import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import type { CostBreakdown } from "@/services/inventory-costing";
import { formatFils, formatFilsRate } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

/** What each movement is called on screen. */
const SOURCE_LABEL: Record<string, string> = {
  purchase: "Purchase",
  purchase_reverse: "Purchase reversed",
  count: "Stock count",
  waste: "Waste",
  pos_import: "Sold (POS)",
  opening: "Opening position",
};

interface Props {
  breakdown: CostBreakdown;
  baseUnit: string;
  purchaseUnit: string;
}

/**
 * How this item's average cost got where it is, one movement at a time.
 *
 * The audit could only identify four unit-conversion and data-entry errors by
 * re-deriving averages from purchase lines by hand, and three items have
 * averages that no sequence of purchases can produce. This is that work, done
 * by the app and kept up to date.
 */
export function CostBreakdown({ breakdown, baseUnit, purchaseUnit }: Props) {
  const { rows, reconciles, itemQtyBase, itemValueFils } = breakdown;

  if (rows.length === 0) {
    return (
      <Card>
        <div className="px-5 py-8 text-center">
          <p className="text-ink-3 text-sm">
            No cost history yet. Every receipt, count, waste entry and sale from
            now on is recorded here with its effect on this item&rsquo;s average
            cost.
          </p>
        </div>
      </Card>
    );
  }

  const flagged = rows.filter((r) => r.flags.length > 0);

  return (
    <Card className="p-0">
      <div className="border-line-2 flex flex-wrap items-center justify-between gap-2 border-b px-5 py-4">
        <div>
          <h2 className="text-base font-bold">Cost breakdown</h2>
          <p className="text-ink-3 mt-0.5 text-xs">
            Every movement, and what it did to the average
          </p>
        </div>
        {flagged.length > 0 && (
          <Badge variant="amber">
            {flagged.length} worth checking
          </Badge>
        )}
      </div>

      {!reconciles && (
        /*
         * Said out loud rather than hidden. It is expected on an item whose
         * history predates this ledger — the backfill could replay purchases
         * and consumption but not the count revaluations, which recorded
         * nothing. A panel that quietly disagreed with the item it describes
         * would be worse than one that admits it.
         */
        <div className="border-line-2 bg-bg border-b px-5 py-3 text-xs">
          <span className="font-semibold">
            These movements do not add up to the stock on hand
          </span>
          <span className="text-ink-3">
            {" "}
            — they total{" "}
            <span className="font-mono">
              {rows.reduce((s, r) => s + r.qtyDelta, 0)} {baseUnit}
            </span>{" "}
            worth{" "}
            <span className="font-mono">
              {formatFils(rows.reduce((s, r) => s + r.valueDeltaFils, 0))} BHD
            </span>
            , while the item holds{" "}
            <span className="font-mono">
              {itemQtyBase} {baseUnit}
            </span>{" "}
            worth{" "}
            <span className="font-mono">{formatFils(itemValueFils)} BHD</span>.
            Normal for history from before movements were recorded.
          </span>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="border-line-2 border-b">
              <Th>Date</Th>
              <Th>Movement</Th>
              <Th right>Quantity</Th>
              <Th right>Cost</Th>
              <Th right>Per {baseUnit}</Th>
              <Th right>Avg before</Th>
              <Th right>Avg after</Th>
              <Th right>Stock after</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                className={`border-line-2 border-b align-top ${
                  row.flags.length > 0 ? "bg-amber-50/60" : ""
                }`}
              >
                <td className="px-5 py-3 whitespace-nowrap">
                  {row.occurredOn}
                </td>
                <td className="px-3 py-3">
                  <div className="font-semibold">
                    {row.sourceType === "purchase" && row.sourceId ? (
                      <Link
                        href={`/owner/purchases/${row.sourceId}`}
                        className="text-navy hover:underline"
                      >
                        Purchase
                      </Link>
                    ) : (
                      (SOURCE_LABEL[row.sourceType] ?? row.sourceType)
                    )}
                  </div>
                  {row.supplierName && (
                    <div className="text-ink-3 text-xs">{row.supplierName}</div>
                  )}
                  {row.purchaseQty !== null && (
                    <div className="text-ink-3 text-xs">
                      {row.purchaseQty} {purchaseUnit}
                      {row.unitCostFils !== null && row.unitCostFils > 0 && (
                        <> @ {formatFilsRate(row.unitCostFils)} BHD</>
                      )}
                    </div>
                  )}
                  {row.note && (
                    <div className="text-ink-3 text-xs italic">{row.note}</div>
                  )}
                </td>
                <td className="px-3 py-3 text-right font-mono whitespace-nowrap">
                  {signed(row.qtyDelta)} {baseUnit}
                </td>
                <td className="px-3 py-3 text-right font-mono whitespace-nowrap">
                  {signedFils(row.valueDeltaFils)}
                </td>
                <td className="px-3 py-3 text-right font-mono">
                  {row.perBaseFils === null
                    ? "—"
                    : formatFilsRate(row.perBaseFils)}
                </td>
                <td className="text-ink-3 px-3 py-3 text-right font-mono">
                  {row.avgBeforeFils === null
                    ? "—"
                    : formatFilsRate(row.avgBeforeFils)}
                </td>
                <td className="px-3 py-3 text-right font-mono font-semibold">
                  {row.preHistory ? (
                    <span className="text-ink-3 font-normal italic">
                      pre-history
                    </span>
                  ) : row.avgAfterFils === null ? (
                    "—"
                  ) : (
                    formatFilsRate(row.avgAfterFils)
                  )}
                </td>
                <td className="px-5 py-3 text-right font-mono whitespace-nowrap">
                  {row.qtyAfter === null ? (
                    <span className="text-ink-3">—</span>
                  ) : (
                    <>
                      <span
                        className={row.qtyAfter < 0 ? "text-rush-red" : ""}
                      >
                        {row.qtyAfter} {baseUnit}
                      </span>
                      <div className="text-ink-3 text-xs">
                        {formatFils(row.valueAfterFils ?? 0)} BHD
                      </div>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {flagged.length > 0 && (
        <div className="border-line-2 border-t px-5 py-4">
          <h3 className="mb-2 flex items-center gap-1.5 text-sm font-bold">
            <AlertTriangle size={14} className="text-amber-600" />
            Worth checking
          </h3>
          <ul className="flex flex-col gap-2">
            {flagged.map((row) =>
              row.flags.map((flag) => (
                <li key={`${row.id}-${flag.kind}`} className="text-[13px]">
                  <span className="font-mono font-semibold">
                    {row.occurredOn}
                  </span>{" "}
                  <span className="text-ink-2">{flag.message}</span>
                </li>
              )),
            )}
          </ul>
          <p className="text-ink-3 mt-3 text-xs">
            These are prompts to look, not errors. A supplier really does change
            price, and a bulk pack really is cheaper per unit.
          </p>
        </div>
      )}
    </Card>
  );
}

function Th({
  children,
  right,
}: {
  children: React.ReactNode;
  right?: boolean;
}) {
  return (
    <th
      className={`text-ink-3 px-3 py-2.5 text-xs font-semibold uppercase first:pl-5 last:pr-5 ${
        right ? "text-right" : "text-left"
      }`}
    >
      {children}
    </th>
  );
}

function signed(n: number): string {
  if (n === 0) return "0";
  return n > 0 ? `+${n}` : `−${Math.abs(n)}`;
}

function signedFils(fils: number): string {
  if (fils === 0) return "0.000";
  const sign = fils > 0 ? "+" : "−";
  return `${sign}${formatFils(Math.abs(fils))}`;
}
