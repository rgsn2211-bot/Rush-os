import type { Trend, TrendMonth } from "@/lib/calculations/trend";
import { formatFils } from "@/lib/calculations/currency";
import { Card } from "@/components/ui/card";

const GREEN = "var(--color-rush-green, #1a7f4b)";
const RED = "var(--color-rush-red, #c0392b)";

const TH = "text-ink-3 px-4 py-2.5 text-xs font-semibold uppercase";
const TD = "px-4 py-2.5 text-sm";

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function monthLabel(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

function signed(fils: number): string {
  return `${fils < 0 ? "−" : ""}${formatFils(Math.abs(fils))}`;
}

/** Signed, for a column where the sign is the only thing carrying direction. */
function pctChange(bps: number | null): string {
  if (bps === null) return "—";
  return `${bps < 0 ? "−" : "+"}${pctSize(bps)}`;
}

/** Unsigned, for a sentence that already says "fell" or "rose". */
function pctSize(bps: number): string {
  return `${(Math.abs(bps) / 100).toFixed(1)}%`;
}

/**
 * Revenue magnitude, one hue, scaled within its own column.
 *
 * Deliberately NOT the same scale as the profit bar beside it. Revenue near
 * 1,000.000 BHD and a net loss near 235.000 are different measures of
 * different size; one shared scale would flatten the profit column to nothing
 * and imply a comparison that does not exist.
 */
function MagnitudeBar({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.max(value > 0 ? 2 : 0, (value / max) * 100) : 0;
  return (
    <div className="bg-bg h-1.5 w-full min-w-16 overflow-hidden rounded-full">
      <div
        className="bg-navy h-full rounded-full"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/**
 * Profit: a diverging bar about a neutral centre, since the sign is the point.
 * Losses grow left of the middle, profits right.
 */
function DivergingBar({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(50, (Math.abs(value) / max) * 50) : 0;
  const negative = value < 0;
  return (
    <div className="bg-bg relative h-1.5 w-full min-w-16 overflow-hidden rounded-full">
      <div className="border-line-2 absolute inset-y-0 left-1/2 w-px border-l" />
      <div
        className="absolute inset-y-0 rounded-full"
        style={{
          width: `${pct}%`,
          [negative ? "right" : "left"]: "50%",
          background: negative ? RED : GREEN,
        }}
      />
    </div>
  );
}

/**
 * Month against month, with the point each one had to reach to pay for itself.
 *
 * Every other page in the app answers for one period at a time, so a 44% slide
 * over five months could run without appearing anywhere. Break-even is derived
 * from each month's own margin — there is no fixed-cost setting to drift out of
 * date.
 */
export function TrendView({ trend }: { trend: Trend }) {
  if (trend.months.length < 2) return null;

  const maxRevenue = Math.max(...trend.months.map((m) => m.revenueFils));
  const maxProfit = Math.max(
    ...trend.months.map((m) => Math.abs(m.netProfitFils)),
  );

  const first = trend.months[0];
  const last = trend.months[trend.months.length - 1];

  const shortfall = (m: TrendMonth) =>
    m.distanceToBreakEvenFils === null ? null : m.distanceToBreakEvenFils;

  const { comparedFrom, comparedTo, revenueChangeBps } = trend;
  const profitable = `${trend.profitableMonths} of ${trend.months.length} ${
    trend.months.length === 1 ? "month" : "months"
  } made a profit.`;

  return (
    <Card className="p-0">
      <div className="border-line-2 border-b px-5 py-4">
        <h2 className="text-base font-bold">Month by month</h2>
        <p className="text-ink-3 mt-0.5 text-xs">
          {`${monthLabel(first.month)} → ${monthLabel(last.month)}. `}
          {revenueChangeBps !== null && comparedFrom && comparedTo && (
            <>
              {`Revenue ${
                revenueChangeBps < 0 ? "fell" : "rose"
              } ${pctSize(revenueChangeBps)} between ${monthLabel(
                comparedFrom.month,
              )} and ${monthLabel(comparedTo.month)}. `}
            </>
          )}
          {`${profitable} `}
          {`“Needed” is the revenue that month’s own margin would have had to bring in to cover everything it paid for. “Per day” counts only the days the shop traded, so a part-month is still comparable.`}
        </p>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-line-2 border-b text-left">
              <th className={TH}>Month</th>
              <th className={`${TH} text-right`}>Revenue</th>
              <th className={`${TH} hidden w-24 sm:table-cell`}></th>
              <th className={`${TH} text-right`}>vs prev</th>
              <th className={`${TH} text-right`}>Per day</th>
              <th className={`${TH} text-right`}>Needed</th>
              <th className={`${TH} text-right`}>Net profit</th>
              <th className={`${TH} hidden w-24 sm:table-cell`}></th>
            </tr>
          </thead>
          <tbody>
            {trend.months.map((m) => {
              const gap = shortfall(m);
              return (
                <tr
                  key={m.month}
                  className="border-line-2 border-b last:border-b-0"
                >
                  <td className={`${TD} font-medium whitespace-nowrap`}>
                    {monthLabel(m.month)}
                    {m.partial ? (
                      <span className="text-ink-3 ml-2 text-xs">
                        {m.tradingDays === 1
                          ? "1 day so far"
                          : `${m.tradingDays} days so far`}
                      </span>
                    ) : (
                      m.tradingDays === 0 && (
                        <span className="text-ink-3 ml-2 text-xs">
                          no trading
                        </span>
                      )
                    )}
                  </td>
                  <td className={`${TD} text-right font-mono`}>
                    {formatFils(m.revenueFils)}
                  </td>
                  <td className={`${TD} hidden sm:table-cell`}>
                    <MagnitudeBar value={m.revenueFils} max={maxRevenue} />
                  </td>
                  <td
                    className={`${TD} text-right font-mono text-xs`}
                    style={{
                      color:
                        m.partial || m.revenueChangeBps === null
                          ? undefined
                          : m.revenueChangeBps < 0
                            ? RED
                            : GREEN,
                    }}
                  >
                    {m.partial ? (
                      <span
                        className="text-ink-3"
                        title="Not comparable yet — this month is still running"
                      >
                        —
                      </span>
                    ) : (
                      pctChange(m.revenueChangeBps)
                    )}
                  </td>
                  <td className={`${TD} text-ink-2 text-right font-mono`}>
                    {m.tradingDays > 0 ? (
                      formatFils(m.revenuePerTradingDayFils)
                    ) : (
                      <span className="text-ink-3">—</span>
                    )}
                  </td>
                  <td className={`${TD} text-ink-2 text-right font-mono`}>
                    {m.breakEvenRevenueFils === null ? (
                      <span
                        className="text-ink-3"
                        title="No margin to reach it"
                      >
                        —
                      </span>
                    ) : (
                      <>
                        {formatFils(m.breakEvenRevenueFils)}
                        {gap !== null && gap < 0 && (
                          <span
                            className="ml-1.5 text-xs"
                            style={{ color: RED }}
                          >
                            −{formatFils(Math.abs(gap))}
                          </span>
                        )}
                      </>
                    )}
                  </td>
                  <td
                    className={`${TD} text-right font-mono font-semibold`}
                    style={{ color: m.netProfitFils < 0 ? RED : GREEN }}
                  >
                    {signed(m.netProfitFils)}
                  </td>
                  <td className={`${TD} hidden sm:table-cell`}>
                    <DivergingBar value={m.netProfitFils} max={maxProfit} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
