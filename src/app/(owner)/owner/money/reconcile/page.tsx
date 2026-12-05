import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { todayInBahrain } from "@/lib/dates";
import {
  getReconciliationWorksheet,
  getBankReconciliations,
  getPeriodLockState,
} from "@/services/money";
import { PageHeader } from "@/components/ui/page-header";
import { ReconcileView } from "@/features/money/reconcile-view";
import { PeriodLockPanel } from "@/features/money/period-lock-panel";
import type { CashAccount } from "@/types/money";

/**
 * Reconcile an account against its statement.
 *
 * The account and the statement date come from the URL so the figures are
 * computed on the server for the date they belong to. A statement dated the
 * 17th compared with today's balance is the bug B2-6 fixed in the balance
 * check, and it would be worse here: every movement since would read as
 * something the bank failed to show.
 */
export default async function ReconcilePage({
  searchParams,
}: {
  searchParams: Promise<{ account?: string; asOf?: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const q = await searchParams;
  const account: CashAccount = q.account === "register" ? "register" : "bank";
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(q.asOf ?? "")
    ? q.asOf!
    : todayInBahrain();

  const [worksheet, history, lock] = await Promise.all([
    getReconciliationWorksheet(db, account, asOf),
    getBankReconciliations(db),
    getPeriodLockState(db),
  ]);

  return (
    <div>
      <Link
        href="/owner/money"
        className="text-ink-2 hover:text-navy mb-3 inline-flex items-center gap-1 text-sm font-semibold"
      >
        &larr; Back to Money
      </Link>
      <PageHeader
        title="Reconcile Account"
        subtitle="Tick off what the statement shows, so a difference is explained instead of written off"
      />
      <ReconcileView worksheet={worksheet} history={history} />
      {/* Checked against the statement, then closed: the order the work
          happens in. The lock itself covers every account. */}
      <PeriodLockPanel state={lock} />
    </div>
  );
}
