import type { SupabaseClient } from "@supabase/supabase-js";
import type { Period } from "@/lib/dates";
import type {
  CommissionRecompute,
  CommissionRecomputeDay,
  CommissionRecomputePreview,
  DeliveryPlatform,
  DeliveryPlatformLite,
  DeliveryPlatformRate,
} from "@/types/delivery";
import type {
  DeliveryPlatformCreateInput,
  DeliveryPlatformUpdateInput,
  DeliveryRateCreateInput,
  DeliveryRecomputeInput,
} from "@/lib/validators/delivery";
import { bhdToFils } from "@/lib/calculations/currency";
import {
  listDeliveryPlatforms,
  getDeliveryPlatform,
  insertDeliveryPlatform,
  updateDeliveryPlatform,
  listDeliveryPlatformsForWorker,
} from "@/repositories/delivery-platforms";
import {
  listRatesForPlatform,
  insertRate,
  deleteRate,
} from "@/repositories/delivery-platform-rates";
import {
  listCommissionRecomputes,
  recomputePlatformCommission,
  reverseCommissionRecompute,
} from "@/repositories/commission-recomputes";
import { listSettlementsBetween } from "@/repositories/settlements";
import { listDeliveryLinesForClosings } from "@/repositories/daily-closing";
import {
  commissionFils,
  rateOn,
} from "@/lib/calculations/delivery-rates";

export async function getPlatforms(
  db: SupabaseClient,
): Promise<DeliveryPlatform[]> {
  return listDeliveryPlatforms(db);
}

export async function getActivePlatforms(
  db: SupabaseClient,
): Promise<DeliveryPlatform[]> {
  const all = await listDeliveryPlatforms(db);
  return all.filter((p) => p.active);
}

/** Cost-free platform list for the worker EOD wizard (no commission shown). */
export async function getPlatformsForWorker(
  db: SupabaseClient,
): Promise<DeliveryPlatformLite[]> {
  return listDeliveryPlatformsForWorker(db);
}

export async function createPlatform(
  db: SupabaseClient,
  input: DeliveryPlatformCreateInput,
): Promise<DeliveryPlatform> {
  return insertDeliveryPlatform(db, {
    name: input.name,
    commissionBps: Math.round(input.commissionPct * 100),
    fixedFeeFils: bhdToFils(input.fixedFeeBhd),
    active: input.active,
  });
}

export async function editPlatform(
  db: SupabaseClient,
  id: string,
  input: DeliveryPlatformUpdateInput,
): Promise<DeliveryPlatform> {
  const existing = await getDeliveryPlatform(db, id);
  if (!existing) throw new Error("Platform not found");

  return updateDeliveryPlatform(db, id, {
    name: input.name,
    commissionBps:
      input.commissionPct === undefined
        ? undefined
        : Math.round(input.commissionPct * 100),
    fixedFeeFils:
      input.fixedFeeBhd === undefined
        ? undefined
        : bhdToFils(input.fixedFeeBhd),
    active: input.active,
    sortOrder: input.sortOrder,
  });
}

// `platformFeeFils` moved to `commissionFils` in
// src/lib/calculations/delivery-rates.ts, beside `rateOn`. The rate rule and
// the arithmetic that consumes it belong in one place: the database has the
// same pair in `platform_rate_on` and `recompute_platform_commission`, and a
// third copy here is a third answer waiting to diverge.

// ---------- Rate history ----------------------------------------------------

/** Every recorded rate for a platform, newest first. */
export async function getPlatformRates(
  db: SupabaseClient,
  platformId: string,
): Promise<DeliveryPlatformRate[]> {
  return listRatesForPlatform(db, platformId);
}

/**
 * Record a rate change.
 *
 * This does NOT re-accrue anything. Past days keep the commission they were
 * accrued at until the owner runs a recompute and sees what it would change —
 * silently moving a closed month's profit because a rate row was added is the
 * opposite of what rate history is for.
 */
export async function addPlatformRate(
  db: SupabaseClient,
  input: DeliveryRateCreateInput,
  createdBy: string,
): Promise<DeliveryPlatformRate> {
  const platform = await getDeliveryPlatform(db, input.platformId);
  if (!platform) throw new Error("Platform not found");

  const existing = await listRatesForPlatform(db, input.platformId);
  if (existing.some((r) => r.effectiveFrom === input.effectiveFrom)) {
    throw new Error(
      `A rate already starts on ${input.effectiveFrom}. Delete it first, or pick another date.`,
    );
  }

  return insertRate(db, {
    platformId: input.platformId,
    effectiveFrom: input.effectiveFrom,
    commissionBps: Math.round(input.commissionPct * 100),
    fixedFeeFils: bhdToFils(input.fixedFeeBhd),
    note: input.note ?? null,
    createdBy,
  });
}

/**
 * Remove a rate row.
 *
 * Refuses the last one: with no rate on record a day's commission is unknown,
 * and the accrual path would fall back to the platform's configured rate while
 * the recompute path would refuse to run — the two disagreeing about the same
 * day is the state this feature exists to remove.
 */
export async function removePlatformRate(
  db: SupabaseClient,
  platformId: string,
  rateId: string,
): Promise<void> {
  const rates = await listRatesForPlatform(db, platformId);
  if (!rates.some((r) => r.id === rateId)) {
    throw new Error("Rate not found for this platform");
  }
  if (rates.length === 1) {
    throw new Error(
      "This is the only rate on record. Add the one that replaces it before deleting this one.",
    );
  }
  return deleteRate(db, rateId);
}

// ---------- Historical commission correction --------------------------------

/**
 * What a recompute would change, per day, without changing anything.
 *
 * Built from the same two inputs the database uses — the day's gross and
 * orders, and the rate in force on its sales date — so the preview and the
 * apply cannot disagree. Nothing is stored: a stored preview goes stale the
 * moment a day is reconciled or a rate row is added.
 */
export async function previewCommissionRecompute(
  db: SupabaseClient,
  platformId: string,
  period: Period,
): Promise<CommissionRecomputePreview> {
  const platform = await getDeliveryPlatform(db, platformId);
  if (!platform) throw new Error("Platform not found");

  const [rates, settlements] = await Promise.all([
    listRatesForPlatform(db, platformId),
    listSettlementsBetween(db, period.fromInclusive, period.toExclusive),
  ]);

  const mine = settlements.filter(
    (s) => s.channel === "delivery" && s.platform === platform.name && s.autoCreated,
  );

  const closingIds = mine
    .map((s) => s.sourceClosingId)
    .filter((id): id is string => id !== null);
  const lines = await listDeliveryLinesForClosings(db, closingIds);
  const ordersByClosing = new Map(
    lines
      .filter((l) => l.platformId === platformId)
      .map((l) => [l.closingId, l.orders]),
  );

  const days: CommissionRecomputeDay[] = [];
  const missingRateDates: string[] = [];
  const reconciledDates: string[] = [];

  for (const s of [...mine].sort((a, b) => a.salesDate.localeCompare(b.salesDate))) {
    const rate = rateOn(rates, s.salesDate);
    if (!rate) {
      missingRateDates.push(s.salesDate);
      continue;
    }
    if (s.status !== "pending") {
      reconciledDates.push(s.salesDate);
      continue;
    }
    const orders = ordersByClosing.get(s.sourceClosingId ?? "") ?? 0;
    const grossFils = s.grossFils ?? 0;
    const afterFils = commissionFils(
      grossFils,
      orders,
      rate.commissionBps,
      rate.fixedFeeFils,
    );
    const beforeFils = s.accruedFeeFils;
    if (beforeFils === afterFils) continue;
    days.push({
      settlementId: s.id,
      salesDate: s.salesDate,
      grossFils,
      orders,
      commissionBps: rate.commissionBps,
      fixedFeeFils: rate.fixedFeeFils,
      beforeFils,
      afterFils,
      deltaFils: afterFils - (beforeFils ?? 0),
    });
  }

  return {
    platformId,
    platform: platform.name,
    periodFrom: period.fromInclusive,
    periodTo: period.toInclusive,
    days,
    deltaFils: days.reduce((sum, d) => sum + d.deltaFils, 0),
    // Commission is an expense, so more commission is less profit.
    netProfitDeltaFils: -days.reduce((sum, d) => sum + d.deltaFils, 0),
    missingRateDates,
    reconciledDates,
  };
}

/** Apply the recompute. One transaction; see `recompute_platform_commission`. */
export async function applyCommissionRecompute(
  db: SupabaseClient,
  input: DeliveryRecomputeInput,
  actor: string,
): Promise<string> {
  return recomputePlatformCommission(db, {
    platformId: input.platformId,
    periodFrom: input.periodFrom,
    periodTo: input.periodTo,
    note: input.note ?? null,
    actor,
  });
}

export async function reverseRecompute(
  db: SupabaseClient,
  id: string,
  actor: string,
): Promise<number> {
  return reverseCommissionRecompute(db, id, actor);
}

export async function getCommissionRecomputes(
  db: SupabaseClient,
): Promise<CommissionRecompute[]> {
  return listCommissionRecomputes(db);
}
