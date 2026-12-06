import Link from "next/link";
import { PackageX } from "lucide-react";
import type { TiedUpStock, TiedUpLine } from "@/lib/calculations/stock-cover";
import type { InventoryItemInsight } from "@/services/inventory-insights";
import { formatFils } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";

type Line = TiedUpLine<InventoryItemInsight>;

const TH = "text-ink-3 px-4 py-2.5 text-left text-xs font-semibold uppercase";
const TD = "px-4 py-2.5 text-sm";

/**
 * Cover is reported in the units the question is asked in. "506 days" is
 * precise and unreadable; "about 1 year 5 months" is the answer.
 */
function coverLabel(days: number | null): string {
  if (days === null) return "not used at all";
  // Past two years the figure is arithmetic, not information: 891 cups
  // against seven used in a month works out at ten and a half years, which
  // reads as a joke and invites doubt about the rest of the table. "Over 2
  // years" is the same fact without the spurious precision.
  if (days >= 730) return "over 2 years";
  if (days >= 365) {
    const years = Math.floor(days / 365);
    const months = Math.round((days - years * 365) / 30);
    if (months === 0) return `about ${years} year${years === 1 ? "" : "s"}`;
    return `about ${years} year${years === 1 ? "" : "s"} ${months} month${
      months === 1 ? "" : "s"
    }`;
  }
  if (days >= 60) return `about ${Math.round(days / 30)} months`;
  return `${Math.round(days)} days`;
}

function stockUnits(line: Line, baseQty: number): string {
  const v = baseQty / (line.item.item.basePerStock || 1);
  return `${Math.round(v * 100) / 100} ${line.item.item.stockUnit}`;
}

function ItemLink({ line }: { line: Line }) {
  return (
    <Link
      href={`/owner/inventory/${line.item.item.id}`}
      className="font-medium hover:underline"
    >
      {line.item.item.name}
    </Link>
  );
}

/**
 * Money on the shelf: what will not be used in the window it was bought for.
 *
 * Deliberately not a "dead stock, write it off" panel. Nothing is suggested
 * for disposal and nothing is adjusted — the figure is the shop's own stock
 * value, sliced, and every line links to the item so the owner can decide.
 */
export function TiedUpPanel({
  tiedUp,
}: {
  tiedUp: TiedUpStock<InventoryItemInsight>;
}) {
  const { overstocked, notMoving, tiedUpFils, excessFils } = tiedUp;
  const count = overstocked.length + notMoving.length;
  if (count === 0) return null;

  return (
    <Card className="p-0">
      <div className="border-line-2 flex items-start gap-3 border-b px-5 py-4">
        <PackageX size={18} className="text-ink-3 mt-0.5 shrink-0" />
        <div>
          <h2 className="text-base font-bold">Money sitting on the shelf</h2>
          <p className="text-ink-2 mt-1 text-sm">
            {count === 1 ? "One item holds" : `${count} items hold`}{" "}
            {formatFils(tiedUpFils)} BHD of stock that will not be used in the
            window it was bought for — {formatFils(excessFils)} BHD of it more
            than the shop can get through. Based on the last 30 days of use;
            nothing here has been changed.
          </p>
        </div>
      </div>

      {overstocked.length > 0 && (
        <div className="border-line-2 border-b px-5 py-4">
          <h3 className="text-sm font-semibold">
            {overstocked.length === 1
              ? "One item will last far longer than it should"
              : `${overstocked.length} items will last far longer than they should`}
          </h3>
          <p className="text-ink-3 mt-0.5 text-xs">
            Still selling, just in much smaller amounts than the shelf holds.
            The target allows for the supplier&apos;s lead time and the
            item&apos;s own buffer, so a slow supplier is never counted here.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-line-2 border-b">
                  <th className={TH}>Item</th>
                  <th className={`${TH} text-right`}>On hand</th>
                  <th className={`${TH} text-right`}>Will last</th>
                  <th className={`${TH} text-right`}>Target</th>
                  <th className={`${TH} text-right`}>Too much by</th>
                </tr>
              </thead>
              <tbody>
                {overstocked.map((line) => (
                  <tr
                    key={line.item.item.id}
                    className="border-line-2 border-b last:border-b-0"
                  >
                    <td className={TD}>
                      <ItemLink line={line} />
                    </td>
                    <td className={`${TD} text-ink-2 text-right`}>
                      {stockUnits(line, line.item.item.stockBaseQty)}
                    </td>
                    <td className={`${TD} text-right`}>
                      {coverLabel(line.coverDays)}
                    </td>
                    <td className={`${TD} text-ink-3 text-right text-xs`}>
                      {line.targetCoverDays} days
                    </td>
                    <td className={`${TD} text-right font-mono font-semibold`}>
                      {formatFils(line.excessValueFils)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {notMoving.length > 0 && (
        <div className="px-5 py-4">
          <h3 className="text-sm font-semibold">
            {notMoving.length === 1
              ? "One item has not moved at all in 30 days"
              : `${notMoving.length} items have not moved at all in 30 days`}
          </h3>
          <p className="text-ink-3 mt-0.5 text-xs">
            Either nothing sold it, or no recipe deducts it. The recipe count
            tells the two apart: an item in no recipe will never move through
            sales however much is sold, and one on a single product may belong
            on several.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-line-2 border-b">
                  <th className={TH}>Item</th>
                  <th className={`${TH} text-right`}>On hand</th>
                  <th className={`${TH} text-right`}>In recipes</th>
                  <th className={`${TH} text-right`}>Value</th>
                </tr>
              </thead>
              <tbody>
                {notMoving.map((line) => (
                  <tr
                    key={line.item.item.id}
                    className="border-line-2 border-b last:border-b-0"
                  >
                    <td className={TD}>
                      <ItemLink line={line} />
                    </td>
                    <td className={`${TD} text-ink-2 text-right`}>
                      {stockUnits(line, line.item.item.stockBaseQty)}
                    </td>
                    <td
                      className={`${TD} text-right`}
                      style={
                        line.recipeCount === 0
                          ? { color: "var(--color-rush-red, #c0392b)" }
                          : undefined
                      }
                    >
                      {line.recipeCount === 0
                        ? "none"
                        : `${line.recipeCount} product${
                            line.recipeCount === 1 ? "" : "s"
                          }`}
                    </td>
                    <td className={`${TD} text-right font-mono font-semibold`}>
                      {formatFils(line.stockValueFils)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}
