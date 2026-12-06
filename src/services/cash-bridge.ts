import type { SupabaseClient } from "@supabase/supabase-js";
import type { Period } from "@/lib/dates";
import { addDays } from "@/lib/dates";
import {
  cashBridgeOf,
  type CashBridge,
  type CashBySource,
} from "@/lib/calculations/cash-bridge";
import {
  getBalanceAsOf,
  listCashMovementsBetween,
} from "@/repositories/cash-movements";
import { getProfitReport } from "@/services/profit";
import type { ProfitReport } from "@/types/reports";

/**
 * The statement that joins the Profit report to the Money page.
 *
 * Both sides are read independently — profit from the closings and the usage
 * ledger, cash from `cash_movements` — and the bridge between them is derived,
 * never plugged. Opening and closing balances come from `getBalanceAsOf` rather
 * than from summing the period's own movements, so if the two disagree the
 * residual says so instead of the arithmetic hiding it.
 */
export async function getCashBridge(
  db: SupabaseClient,
  period: Period,
  /**
   * The Profit report for the same period, when the caller already has it.
   * The Profit page does — passing it in saves recomputing the single most
   * expensive read in the application.
   */
  existingReport?: ProfitReport,
): Promise<CashBridge> {
  const dayBefore = addDays(period.fromInclusive, -1);

  const [report, movements, openRegister, openBank, closeRegister, closeBank] =
    await Promise.all([
      existingReport ?? getProfitReport(db, period),
      listCashMovementsBetween(db, period.fromInclusive, period.toExclusive),
      getBalanceAsOf(db, "register", dayBefore),
      getBalanceAsOf(db, "bank", dayBefore),
      getBalanceAsOf(db, "register", period.toInclusive),
      getBalanceAsOf(db, "bank", period.toInclusive),
    ]);

  // Netted per source type: a category's cash effect is the sum of its ins
  // minus its outs, so a transfer's two legs cancel and only real movement
  // between the shop and the outside world survives.
  const bySource = new Map<string | null, number>();
  for (const m of movements) {
    const signed = m.direction === "in" ? m.amountFils : -m.amountFils;
    bySource.set(m.sourceType, (bySource.get(m.sourceType) ?? 0) + signed);
  }
  const cash: CashBySource[] = [...bySource.entries()].map(
    ([sourceType, netFils]) => ({ sourceType, netFils }),
  );

  return cashBridgeOf({
    profit: {
      netProfitFils: report.summary.netProfitFils,
      revenueFils: report.summary.netSalesFils,
      cogsFils: report.summary.cogsFils,
      lossesFils: report.summary.lossesFils,
      expensesFils: report.summary.expensesFils,
      feesFils: report.summary.feesFils,
      otherPlFils: report.summary.otherPlNetFils,
    },
    cash,
    openingCashFils: openRegister + openBank,
    closingCashFils: closeRegister + closeBank,
  });
}
