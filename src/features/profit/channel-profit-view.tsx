import type { ChannelProfit } from "@/lib/calculations/channel-profit";
import { formatFils } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";

const GREEN = "var(--color-rush-green, #1a7f4b)";
const RED = "var(--color-rush-red, #c0392b)";

const TH = "text-ink-3 px-4 py-2.5 text-xs font-semibold uppercase";
const TD = "px-4 py-2.5 text-sm";

function pct(bps: number): string {
  return `${(bps / 100).toFixed(1)}%`;
}

/**
 * What each way of selling is worth per order.
 *
 * The right-hand column is the one the owner is actually asking about: after
 * the platform's cut and the cost of the ingredients, how much of a typical
 * order is left. A delivery order and a till order are the same coffee and
 * nothing like the same money.
 */
export function ChannelProfitView({ channels }: { channels: ChannelProfit }) {
  if (channels.lines.every((l) => l.grossFils === 0 && l.feesFils === 0)) {
    return null;
  }

  const best = Math.max(
    ...channels.lines.map((l) => l.contributionPerOrderFils),
  );

  return (
    <Card className="p-0">
      <div className="border-line-2 border-b px-5 py-4">
        <h2 className="text-base font-bold">What each channel is worth</h2>
        <p className="text-ink-3 mt-0.5 text-xs">
          Cost of sales per channel is an estimate: the POS file gives the
          day&apos;s items, not which door each order came through, so every
          channel is charged the shop&apos;s own rate of {pct(channels.cogsRateBps)}.
          The menu is the same whichever way it sells.
        </p>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-line-2 border-b text-left">
              <th className={TH}>Channel</th>
              <th className={`${TH} text-right`}>Orders</th>
              <th className={`${TH} text-right`}>Sales</th>
              {/*
                Without this column the table misleads: BenefitPay can show no
                fee at all and still leave less per order than a platform
                taking 10%, because its tickets are half the size. That is a
                fact about the orders, not about the rail, and the reader
                cannot tell which unless the ticket is on the page.
              */}
              <th className={`${TH} text-right`}>Avg order</th>
              <th className={`${TH} text-right`}>Their cut</th>
              <th className={`${TH} text-right`}>You keep</th>
              <th className={`${TH} text-right`}>Left per order</th>
            </tr>
          </thead>
          <tbody>
            {channels.lines.map((l) => (
              <tr
                key={l.key}
                className="border-line-2 border-b last:border-b-0"
              >
                <td className={`${TD} font-medium`}>
                  {l.label}
                  {l.grossFils === 0 && l.feesFils !== 0 && (
                    <span className="text-ink-3 ml-2 text-xs">
                      charged, no sales
                    </span>
                  )}
                </td>
                <td className={`${TD} text-ink-2 text-right font-mono`}>
                  {l.orders || "—"}
                </td>
                <td className={`${TD} text-right font-mono`}>
                  {formatFils(l.grossFils)}
                </td>
                <td className={`${TD} text-ink-2 text-right font-mono`}>
                  {l.orders > 0 ? formatFils(l.avgTicketFils) : "—"}
                </td>
                <td className={`${TD} text-right font-mono`}>
                  {l.feesFils === 0 ? (
                    <span className="text-ink-3">—</span>
                  ) : (
                    <>
                      {formatFils(l.feesFils)}
                      <span className="text-ink-3 ml-1.5 text-xs">
                        {pct(l.feeRateBps)}
                      </span>
                    </>
                  )}
                </td>
                <td className={`${TD} text-right font-mono`}>
                  {formatFils(l.netRevenueFils)}
                </td>
                <td
                  className={`${TD} text-right font-mono font-semibold`}
                  style={{
                    color:
                      l.contributionPerOrderFils < 0
                        ? RED
                        : l.orders > 0 && l.contributionPerOrderFils === best
                          ? GREEN
                          : undefined,
                  }}
                >
                  {l.orders > 0 ? formatFils(l.contributionPerOrderFils) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="border-line-2 bg-bg flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3 text-sm">
        <span className="text-ink-2">
          {channels.totals.orders} orders ·{" "}
          {formatFils(channels.totals.feesFils)} BHD kept by the rails and
          platforms
        </span>
        <span className="font-mono font-bold">
          {formatFils(channels.totals.netRevenueFils)} BHD
        </span>
      </div>
    </Card>
  );
}
