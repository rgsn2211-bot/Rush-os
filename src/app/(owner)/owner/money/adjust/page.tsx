import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import {
  getAccountBalance,
  getAllBalanceAdjustments,
  getOpeningBalances,
} from "@/services/money";
import { PageHeader } from "@/components/ui/page-header";
import { BalanceAdjust } from "@/features/money/balance-adjust";
import { OpeningBalancePanel } from "@/features/money/opening-balance-panel";
import type { CashAccount } from "@/types/money";

/**
 * Reconcile an account against a physical count.
 *
 * Reachable with the day and figure prefilled from a closing's drawer count —
 * the closing itself never posts the difference, because an adjustment to the
 * till is a deliberate act and gets its own record.
 */
export default async function AdjustBalancePage({
  searchParams,
}: {
  searchParams: Promise<{
    account?: string;
    date?: string;
    amount?: string;
    note?: string;
  }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const q = await searchParams;
  // Only shapes the form can actually use. A bad date would otherwise be sent
  // to the balances endpoint and come back empty with nothing explaining why.
  const account: CashAccount | undefined =
    q.account === "register" || q.account === "bank" ? q.account : undefined;
  const initial = {
    account,
    occurredOn: /^\d{4}-\d{2}-\d{2}$/.test(q.date ?? "") ? q.date : undefined,
    actualBhd: /^\d+(\.\d{1,3})?$/.test(q.amount ?? "") ? q.amount : undefined,
    note: q.note?.slice(0, 200),
  };

  const [registerBalanceFils, bankBalanceFils, adjustments, opening] =
    await Promise.all([
      getAccountBalance(db, "register"),
      getAccountBalance(db, "bank"),
      getAllBalanceAdjustments(db),
      getOpeningBalances(db),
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
        title="Adjust Balances"
        subtitle="Count the real money, enter it, and the app fixes the difference — every check is logged"
      />
      <BalanceAdjust
        registerBalanceFils={registerBalanceFils}
        bankBalanceFils={bankBalanceFils}
        adjustments={adjustments}
        initial={initial}
      />
      <OpeningBalancePanel opening={opening} />
    </div>
  );
}
