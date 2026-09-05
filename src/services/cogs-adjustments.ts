/**
 * Manual COGS adjustments — owner corrections to a period's cost of goods for
 * cost the usage ledger never saw.
 *
 * The ledger only knows what it was told: POS deductions, waste, count
 * variances. A late supplier invoice, a price correction, stock used for
 * something nobody logged — none of that reaches it. Rather than leaving the
 * month understated (or faking a waste entry, which would corrupt the loss
 * reports), the owner states the figure and it posts as its own labelled line.
 *
 * Value-only by design: stock and the ledger are untouched. See the migration
 * header for why that trade-off is the right one.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  insertCogsAdjustment,
  listCogsAdjustmentsBetween,
  deleteCogsAdjustment,
  type CogsAdjustment,
} from "@/repositories/cogs-adjustments";
import type { CogsAdjustmentInput } from "@/lib/validators/inventory";
import { todayInBahrain, type Period } from "@/lib/dates";

export type { CogsAdjustment };

export async function recordCogsAdjustment(
  db: SupabaseClient,
  input: CogsAdjustmentInput,
  createdBy: string,
): Promise<CogsAdjustment> {
  return insertCogsAdjustment(db, {
    effectiveOn: input.effectiveOn ?? todayInBahrain(),
    amountFils: input.amountFils,
    inventoryItemId: input.inventoryItemId ?? null,
    reason: input.reason,
    note: input.note ?? null,
    createdBy,
  });
}

export async function getCogsAdjustments(
  db: SupabaseClient,
  period: Period,
): Promise<CogsAdjustment[]> {
  const rows = await listCogsAdjustmentsBetween(
    db,
    period.fromInclusive,
    period.toExclusive,
  );
  // Newest first. Sorted here because the fake DB used in tests treats
  // .order() as a no-op, and the volumes are trivial for one shop.
  return rows.sort((a, b) => b.effectiveOn.localeCompare(a.effectiveOn));
}

/** Removing an adjustment reverses it exactly — nothing else has to change. */
export async function removeCogsAdjustment(
  db: SupabaseClient,
  id: string,
): Promise<void> {
  await deleteCogsAdjustment(db, id);
}

/** Total adjustment for a period, in fils. Signed. */
export function sumAdjustments(rows: CogsAdjustment[]): number {
  return rows.reduce((sum, r) => sum + r.amountFils, 0);
}
