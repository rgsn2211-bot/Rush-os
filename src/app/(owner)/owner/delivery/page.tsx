import { createClient } from "@/lib/supabase/server";
import { requireOwner } from "@/lib/auth";
import { resolvePeriod } from "@/lib/dates";
import { getPlatforms } from "@/services/delivery";
import { getAllSettlements, getSettlementLedgers } from "@/services/money";
import { PeriodPicker } from "@/components/ui/period-picker";
import { DeliveryDashboard } from "@/features/delivery/delivery-dashboard";

export default async function DeliveryPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const db = await createClient();
  await requireOwner(db);

  const { from, to } = await searchParams;
  const period = resolvePeriod(from, to);

  // Settlements are NOT filtered to the period: a pending one from August is
  // still owed in December, and hiding it would make the receivable look
  // settled. The ledger tiles carry the dates instead — position as at the
  // period end, activity inside it.
  const [platforms, settlements, ledgers] = await Promise.all([
    getPlatforms(db),
    getAllSettlements(db),
    getSettlementLedgers(db, period),
  ]);

  // Delivery settlements only — card/BenefitPay live in the Money › Cash Flow tab.
  const deliverySettlements = settlements.filter(
    (s) => s.channel === "delivery",
  );
  const deliveryLedgers = ledgers.filter((l) => l.channel === "delivery");

  return (
    <DeliveryDashboard
      platforms={platforms}
      settlements={deliverySettlements}
      ledgers={deliveryLedgers}
      fromInclusive={period.fromInclusive}
      toExclusive={period.toExclusive}
      periodPicker={
        <PeriodPicker
          fromInclusive={period.fromInclusive}
          toInclusive={period.toInclusive}
        />
      }
    />
  );
}
