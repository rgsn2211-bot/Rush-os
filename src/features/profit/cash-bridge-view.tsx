import { AlertTriangle } from "lucide-react";
import type { CashBridge } from "@/lib/calculations/cash-bridge";
import { formatFils } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";

const GREEN = "var(--color-rush-green, #1a7f4b)";
const RED = "var(--color-rush-red, #c0392b)";

/** A movement: always carries its direction, so +0.000 reads as "nothing". */
function signed(fils: number): string {
  return `${fils < 0 ? "−" : "+"}${formatFils(Math.abs(fils))}`;
}

/**
 * A balance: no leading plus, but the same typographic minus as every other
 * figure on the page. `formatFils` emits a plain hyphen, which sits oddly
 * beside the − used in the rows above.
 */
function balance(fils: number): string {
  return `${fils < 0 ? "−" : ""}${formatFils(Math.abs(fils))}`;
}

/**
 * From profit to cash: the statement that stops the owner having to choose
 * which number to believe.
 *
 * It lives at the bottom of the Profit page on purpose. Profit is where the
 * confusing figure is, and the honest answer to "but the bank says otherwise"
 * belongs next to it rather than in another section the owner would have to
 * know to go looking for.
 */
export function CashBridgeView({ bridge }: { bridge: CashBridge }) {
  const rows = [
    {
      label: "Net profit for the period",
      fils: bridge.netProfitFils,
      bold: true,
      note: null as string | null,
    },
    ...bridge.lines.map((l) => ({
      label: l.label,
      fils: l.fils,
      bold: false,
      note: l.note,
    })),
    {
      label: "Change in money you hold",
      fils: bridge.explainedChangeFils,
      bold: true,
      note: null as string | null,
    },
  ];

  return (
    <Card className="p-0">
      <div className="border-line-2 border-b px-5 py-4">
        <h2 className="text-base font-bold">From profit to cash</h2>
        <p className="text-ink-3 mt-0.5 text-xs">
          Why the profit above and the money in the till and bank are different
          numbers — and they should be
        </p>
      </div>

      <div className="flex flex-col text-sm">
        {rows.map((row, i) => (
          <div
            key={`${row.label}-${i}`}
            className={`border-line-2 border-b px-5 py-3 last:border-b-0 ${
              row.bold ? "bg-bg font-bold" : ""
            }`}
          >
            <div className="flex items-center justify-between gap-4">
              <span className={row.bold ? "" : "text-ink-2"}>{row.label}</span>
              <span
                className="font-mono whitespace-nowrap"
                style={{ color: row.fils < 0 ? RED : row.fils > 0 ? GREEN : undefined }}
              >
                {signed(row.fils)}
              </span>
            </div>
            {row.note && !row.bold && row.fils !== 0 && (
              <p className="text-ink-3 mt-1 max-w-prose text-xs">{row.note}</p>
            )}
          </div>
        ))}
      </div>

      <div className="border-line-2 bg-bg flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3 text-sm">
        <span className="text-ink-2">
          Money held at the start{" "}
          <span className="font-mono">
            {balance(bridge.openingCashFils)}
          </span>{" "}
          → at the end{" "}
          <span className="font-mono font-semibold">
            {balance(bridge.closingCashFils)}
          </span>{" "}
          BHD
        </span>
        <span className="text-ink-3 text-xs">register + bank together</span>
      </div>

      {bridge.residualFils !== 0 && (
        <div className="flex items-start gap-3 border-t border-amber-200 bg-amber-50 px-5 py-3">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-600" />
          <p className="text-ink-2 text-sm">
            <span className="font-mono font-semibold">
              {signed(bridge.residualFils)} BHD
            </span>{" "}
            of the change in money is not explained by any line above. The
            balances and the recorded movements disagree by that much, which
            should not happen — worth checking against your bank statement
            before trusting either figure.
          </p>
        </div>
      )}

      {bridge.unmappedSources.length > 0 && (
        <div className="border-line-2 border-t px-5 py-3">
          <p className="text-ink-3 text-xs">
            Money moved for{" "}
            {bridge.unmappedSources.length === 1 ? "a reason" : "reasons"} this
            statement does not have a line for (
            {bridge.unmappedSources.join(", ")}). It is counted under &ldquo;Other
            money movements&rdquo; so the total is right, but it deserves a line
            of its own.
          </p>
        </div>
      )}
    </Card>
  );
}
