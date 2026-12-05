import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { resolvePeriod } from "@/lib/dates";
import {
  getMoneySummary,
  getAllExpenses,
  getAllCashMovements,
  getApprovedPurchases,
  getPayablesAgeing,
  getSettlementLedgers,
  getCashFlowProjection,
  getAllRecurringCosts,
  getOwnerCapital,
  getCapitalOverview,
  getUnclassifiedMovements,
  getPeriodLockState,
} from "@/services/money";
import type { Purchase } from "@/types/inventory";
import { getAllSuppliers } from "@/services/suppliers";
import { PeriodPicker } from "@/components/ui/period-picker";
import { MoneyDashboard } from "@/features/money/money-dashboard";
import type { PurchaseRow } from "@/features/money/types";

export default async function MoneyPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const { from, to } = await searchParams;
  const period = resolvePeriod(from, to);

  const [
    summary,
    expenses,
    cashMovements,
    purchases,
    payablesAgeing,
    suppliers,
    ledgers,
    projection,
    recurringCosts,
    capitalEntries,
    capitalOverview,
    unclassified,
    lock,
  ] = await Promise.all([
    getMoneySummary(db),
    getAllExpenses(db),
    getAllCashMovements(db),
    getApprovedPurchases(db),
    getPayablesAgeing(db),
    getAllSuppliers(db),
    getSettlementLedgers(db, period),
    getCashFlowProjection(db),
    getAllRecurringCosts(db),
    getOwnerCapital(db),
    getCapitalOverview(db),
    getUnclassifiedMovements(db),
    getPeriodLockState(db),
  ]);

  const supplierNames = new Map(suppliers.map((s) => [s.id, s.name]));
  const toRow = (p: Purchase): PurchaseRow => ({
    id: p.id,
    supplierName: p.supplierId
      ? supplierNames.get(p.supplierId) ?? "Unknown supplier"
      : "Cash purchase",
    purchasedOn: p.purchasedOn,
    isPaid: p.isPaid,
    paidMethod: p.paidMethod,
    dueDate: p.dueDate,
    totalFils: p.totalFils,
    status: p.status,
  });

  return (
    <MoneyDashboard
      summary={summary}
      expenses={expenses}
      cashMovements={cashMovements}
      purchases={purchases.map(toRow)}
      payablesAgeing={payablesAgeing}
      ledgers={ledgers}
      projection={projection}
      recurringCosts={recurringCosts}
      capital={{
        position: capitalOverview.position,
        entries: capitalEntries,
        unclassified,
        fundingGapFils: capitalOverview.fundingGapFils,
      }}
      lock={lock}
      periodPicker={
        <PeriodPicker
          fromInclusive={period.fromInclusive}
          toInclusive={period.toInclusive}
        />
      }
    />
  );
}
