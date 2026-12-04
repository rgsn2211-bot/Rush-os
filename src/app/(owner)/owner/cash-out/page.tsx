import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { getAllCashOuts } from "@/services/register-cash-out";
import { getAccountBalances } from "@/services/money";
import { PageHeader } from "@/components/ui/page-header";
import { CashOutList } from "@/features/cash-out/cash-out-list";

export default async function OwnerCashOutPage() {
  const db = await createClient();
  await requireOwner(db);

  // A cash-out hits the register when the worker submits it, so the owner
  // reviews these against the till position as it stands now.
  const [cashOuts, balances] = await Promise.all([
    getAllCashOuts(db),
    getAccountBalances(db),
  ]);

  return (
    <div>
      <PageHeader
        title="Register Cash Out"
        subtitle="Review worker cash-outs. The register already dropped when recorded; rejecting refunds it."
      />
      <CashOutList
        cashOuts={cashOuts}
        registerBalanceFils={balances.registerBalanceFils}
      />
    </div>
  );
}
