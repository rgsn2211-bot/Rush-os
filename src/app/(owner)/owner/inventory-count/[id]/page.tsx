import { notFound } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { getCountWithItems, previewCount } from "@/services/inventory-count";
import { getAllItems } from "@/services/inventory";
import { PageHeader } from "@/components/ui/page-header";
import { Badge } from "@/components/ui/badge";
import { InventoryCountDetail } from "@/features/inventory-count/inventory-count-detail";

export default async function InventoryCountDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const { id } = await params;
  const [count, items] = await Promise.all([
    getCountWithItems(db, id),
    getAllItems(db),
  ]);
  if (!count) notFound();

  // What approving would book, computed before the owner decides. Only for a
  // count that has not been approved yet: once it is approved the figures on
  // the page are the ones that were actually booked.
  const preview =
    count.status === "needs_review" ? await previewCount(db, id) : null;

  function statusBadge(status: string) {
    switch (status) {
      case "needs_review":
        return <Badge variant="amber">Pending</Badge>;
      case "approved":
        return <Badge variant="green">Approved</Badge>;
      case "voided":
        return <Badge variant="red">Rejected</Badge>;
      default:
        return <Badge variant="default">{status}</Badge>;
    }
  }

  return (
    <div>
      <Link
        href="/owner/inventory-count"
        className="text-ink-2 hover:text-navy mb-3 inline-flex items-center gap-1 text-sm font-semibold"
      >
        &larr; Back to Inventory Counts
      </Link>

      <PageHeader
        title={`Count · ${new Date(count.countedAt).toLocaleDateString()}`}
        subtitle={`${count.submitterName ?? "Unknown"} · ${count.items.length} item${
          count.items.length !== 1 ? "s" : ""
        }${count.notes ? ` · ${count.notes}` : ""}`}
        actions={statusBadge(count.status)}
      />

      <InventoryCountDetail count={count} items={items} preview={preview} />
    </div>
  );
}
