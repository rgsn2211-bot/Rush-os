import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { getOwnerAlerts } from "@/services/alerts";
import { PageHeader } from "@/components/ui/page-header";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import {
  AlertTriangle,
  ClipboardCheck,
  Trash2,
  CalendarClock,
  PackageX,
} from "lucide-react";

export default async function AlertsPage() {
  const db = await createClient();
  await requireOwner(db);

  const alerts = await getOwnerAlerts(db);
  const lowStockAlerts = alerts.filter((a) => a.type === "low_stock");
  const negativeStockAlerts = alerts.filter((a) => a.type === "negative_stock");
  const highWasteAlerts = alerts.filter((a) => a.type === "high_waste");
  const reviewAlerts = alerts.filter((a) => a.type === "pending_review");
  // Expiry alerts have always been generated and were never rendered: they
  // counted towards "N alerts need attention" and then appeared nowhere, so
  // the page under-reported itself. Ten lots are inside the window today.
  const expiryAlerts = alerts.filter(
    (a) => a.type === "expiring" || a.type === "expired",
  );
  const idleStockAlerts = alerts.filter((a) => a.type === "stock_not_moving");

  return (
    <div>
      <PageHeader
        title="Alerts"
        subtitle={
          alerts.length > 0
            ? `${alerts.length} alert${alerts.length !== 1 ? "s" : ""} need attention`
            : "All clear"
        }
      />

      {alerts.length === 0 ? (
        <EmptyState message="No alerts right now. Everything looks good." />
      ) : (
        <div className="flex flex-col gap-5">
          {/* Pending reviews */}
          {reviewAlerts.length > 0 && (
            <div>
              <h2 className="text-ink mb-3 flex items-center gap-2 text-base font-bold">
                <ClipboardCheck size={18} className="text-amber-500" />
                Pending Reviews
              </h2>
              {reviewAlerts.map((a) => (
                <Link key={a.id} href={a.link}>
                  <Card className="hover:border-navy transition-colors">
                    <div className="flex items-center justify-between px-5 py-4">
                      <div>
                        <div className="text-[15px] font-semibold">
                          {a.title}
                        </div>
                        <div className="text-ink-3 mt-0.5 text-sm">
                          {a.detail}
                        </div>
                      </div>
                      <Badge variant="amber">Review</Badge>
                    </div>
                  </Card>
                </Link>
              ))}
            </div>
          )}

          {/* Expiring and expired lots */}
          {expiryAlerts.length > 0 && (
            <div>
              <h2 className="text-ink mb-3 flex items-center gap-2 text-base font-bold">
                <CalendarClock size={18} className="text-rush-red" />
                Expiring ({expiryAlerts.length})
              </h2>
              <Card className="p-0">
                {expiryAlerts.map((a, i) => (
                  <Link
                    key={a.id}
                    href={a.link}
                    className={`hover:bg-bg flex items-center justify-between gap-3 px-5 py-3.5 ${
                      i > 0 ? "border-line-2 border-t" : ""
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-[15px] font-semibold">{a.title}</div>
                      <div className="text-ink-3 text-sm">{a.detail}</div>
                    </div>
                    <Badge variant={a.type === "expired" ? "red" : "amber"}>
                      {a.type === "expired" ? "Expired" : "Soon"}
                    </Badge>
                  </Link>
                ))}
              </Card>
            </div>
          )}

          {/* Negative stock — sold/used more than the system had on hand */}
          {negativeStockAlerts.length > 0 && (
            <div>
              <h2 className="text-ink mb-3 flex items-center gap-2 text-base font-bold">
                <AlertTriangle size={18} className="text-rush-red" />
                Negative Stock ({negativeStockAlerts.length})
              </h2>
              <Card className="p-0">
                {negativeStockAlerts.map((a, i) => (
                  <Link
                    key={a.id}
                    href={a.link}
                    className={`hover:bg-bg flex items-center justify-between px-5 py-3.5 ${
                      i > 0 ? "border-line-2 border-t" : ""
                    }`}
                  >
                    <div>
                      <div className="text-[15px] font-semibold">{a.title}</div>
                      <div className="text-ink-3 text-sm">{a.detail}</div>
                    </div>
                    <Badge variant="red">Negative</Badge>
                  </Link>
                ))}
              </Card>
            </div>
          )}

          {/* High waste — an item losing more than the threshold share */}
          {highWasteAlerts.length > 0 && (
            <div>
              <h2 className="text-ink mb-3 flex items-center gap-2 text-base font-bold">
                <Trash2 size={18} className="text-rush-red" />
                High Waste ({highWasteAlerts.length})
              </h2>
              <Card className="p-0">
                {highWasteAlerts.map((a, i) => (
                  <Link
                    key={a.id}
                    href={a.link}
                    className={`hover:bg-bg flex items-center justify-between gap-3 px-5 py-3.5 ${
                      i > 0 ? "border-line-2 border-t" : ""
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-[15px] font-semibold">{a.title}</div>
                      <div className="text-ink-3 text-sm">{a.detail}</div>
                    </div>
                    <Badge variant="red">Waste</Badge>
                  </Link>
                ))}
              </Card>
              <p className="text-ink-3 mt-2 text-xs">
                Check the detail before acting — if some of it was really used
                rather than lost, adjust it there and the alert clears.
              </p>
            </div>
          )}

          {/* Low stock */}
          {lowStockAlerts.length > 0 && (
            <div>
              <h2 className="text-ink mb-3 flex items-center gap-2 text-base font-bold">
                <AlertTriangle size={18} className="text-rush-red" />
                Low Stock ({lowStockAlerts.length})
              </h2>
              <Card className="p-0">
                {lowStockAlerts.map((a, i) => (
                  <Link
                    key={a.id}
                    href={a.link}
                    className={`hover:bg-bg flex items-center justify-between px-5 py-3.5 ${
                      i > 0 ? "border-line-2 border-t" : ""
                    }`}
                  >
                    <div>
                      <div className="text-[15px] font-semibold">{a.title}</div>
                      <div className="text-ink-3 text-sm">{a.detail}</div>
                    </div>
                    <Badge variant="red">Low</Badge>
                  </Link>
                ))}
              </Card>
            </div>
          )}

          {/* Stock that has not moved at all — money on the shelf */}
          {idleStockAlerts.length > 0 && (
            <div>
              <h2 className="text-ink mb-3 flex items-center gap-2 text-base font-bold">
                <PackageX size={18} className="text-ink-3" />
                Not moving
              </h2>
              {idleStockAlerts.map((a) => (
                <Link key={a.id} href={a.link}>
                  <Card className="hover:border-navy transition-colors">
                    <div className="flex items-center justify-between gap-3 px-5 py-4">
                      <div className="min-w-0">
                        <div className="text-[15px] font-semibold">
                          {a.title}
                        </div>
                        <div className="text-ink-3 mt-0.5 text-sm">
                          {a.detail}
                        </div>
                      </div>
                      <Badge variant="amber">Review</Badge>
                    </div>
                  </Card>
                </Link>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
