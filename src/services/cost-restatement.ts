import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  CostRestatement,
  CostingMethod,
  InventoryUsage,
} from "@/types/inventory";
import {
  costingVarianceFils,
  effectiveCogsFils,
  findOverlaps,
  narrowedStart,
  originalBasisFils,
  restatedCogsFils,
  type RestatementPeriod,
} from "@/lib/calculations/cost-restatement";
import { averageUnitCostFils } from "@/lib/calculations/costing";
import { getInventoryItem } from "@/repositories/inventory-items";
import {
  getEarliestUsageDate,
  listUsageForItemBetween,
} from "@/repositories/inventory-usage";
import {
  applyCostRestatement,
  getRestatement,
  listAllRestatements,
  listAppliedRestatementsForItem,
  listRestatementsForItem,
  reverseCostRestatement,
} from "@/repositories/cost-restatements";
import {
  getRecipeIngredients,
  listProductsUsingItem,
} from "@/repositories/products";
import { todayInBahrain } from "@/lib/dates";

/** One month's worth of the change a restatement would make. */
export interface RestatementMonthLine {
  /** `YYYY-MM`. */
  month: string;
  qtyBase: number;
  originalCogsFils: number;
  restatedCogsFils: number;
  /** Positive = the restated basis costs less, so profit improves by this. */
  varianceFils: number;
}

/** What one product's recipe cost and margin become under the new rate. */
export interface RestatementProductLine {
  productId: string;
  name: string;
  priceFils: number;
  /** Quantity of the restated item the recipe uses, in base units. */
  qtyBase: number;
  oldLineCostFils: number;
  newLineCostFils: number;
  /** Signed: positive = the product costs more under the new rate. */
  deltaFils: number;
}

export interface RestatementPreview {
  inventoryItemId: string;
  itemName: string;
  baseUnit: string;
  fromMethod: CostingMethod;
  oldRateFils: number;
  newRateFils: number;
  periodFrom: string;
  periodTo: string;
  rowCount: number;
  qtyBase: number;
  originalCogsFils: number;
  restatedCogsFils: number;
  /** ΔCOGS, and therefore ΔGross profit and ΔNet profit, all the same figure. */
  varianceFils: number;
  byMonth: RestatementMonthLine[];
  /** Split out because the two land in different places in the P&L. */
  posCogsVarianceFils: number;
  lossesVarianceFils: number;
  products: RestatementProductLine[];
  /** Applied restatements this one would collide with, and over which days. */
  overlaps: {
    restatement: CostRestatement;
    overlap: RestatementPeriod;
    /** Where the new period could start instead, to keep both. Null = cannot. */
    narrowTo: string | null;
  }[];
}

/**
 * What a restatement would do, computed from the ledger as it stands now.
 *
 * Mandatory before applying, and deliberately NOT stored: a saved preview goes
 * stale the moment anything is imported into the period, and the owner would
 * then approve figures that no longer describe what would happen.
 *
 * `periodFrom`/`periodTo` may be null for "all history", which resolves to the
 * item's first consumption and today.
 */
export async function previewRestatement(
  db: SupabaseClient,
  input: {
    inventoryItemId: string;
    newRateFils: number;
    periodFrom?: string | null;
    periodTo?: string | null;
  },
): Promise<RestatementPreview> {
  if (input.newRateFils < 0) {
    throw new Error("The new cost cannot be negative");
  }
  const item = await getInventoryItem(db, input.inventoryItemId);
  if (!item) throw new Error("Inventory item not found");

  const earliest = await getEarliestUsageDate(db, item.id);
  const periodFrom = input.periodFrom ?? earliest ?? todayInBahrain();
  const periodTo = input.periodTo ?? todayInBahrain();
  if (periodTo < periodFrom) {
    throw new Error("The period ends before it starts");
  }

  // The repository reads [from, to), the restatement covers [from, to] — so the
  // preview must ask for one more day or it would describe fewer rows than the
  // apply would touch.
  const rows = await listUsageForItemBetween(
    db,
    item.id,
    periodFrom,
    addDay(periodTo),
  );

  const oldRateFils =
    item.costingMethod === "fixed"
      ? item.defaultCostFils
      : (averageUnitCostFils({
          baseQty: item.stockBaseQty,
          valueFils: item.stockValueFils,
        }) || item.defaultCostFils);

  const monthMap = new Map<string, RestatementMonthLine>();
  let qtyBase = 0;
  let posVariance = 0;
  let lossVariance = 0;

  for (const row of rows) {
    const before = effectiveCogsFils(row);
    const after = restatedCogsFils(row.qtyBase, input.newRateFils);
    const month = row.occurredOn.slice(0, 7);
    const line =
      monthMap.get(month) ??
      ({
        month,
        qtyBase: 0,
        originalCogsFils: 0,
        restatedCogsFils: 0,
        varianceFils: 0,
      } satisfies RestatementMonthLine);
    line.qtyBase += row.qtyBase;
    line.originalCogsFils += row.originalCogsFils ?? row.cogsFils;
    line.restatedCogsFils += after;
    monthMap.set(month, line);

    qtyBase += row.qtyBase;
    // Keyed on sourceType, like the Profit report itself: a POS deduction is
    // COGS, waste and count variance are losses. Both reduce net profit, but
    // the owner reads them in different places and a single blended figure
    // would hide which one moved.
    const delta = before - after;
    if (row.sourceType === "pos_import") posVariance += delta;
    else lossVariance += delta;
  }

  for (const line of monthMap.values()) {
    line.varianceFils = line.originalCogsFils - line.restatedCogsFils;
  }

  const applied = await listAppliedRestatementsForItem(db, item.id);
  const candidate = { periodFrom, periodTo };

  return {
    inventoryItemId: item.id,
    itemName: item.name,
    baseUnit: item.baseUnit,
    fromMethod: item.costingMethod,
    oldRateFils,
    newRateFils: input.newRateFils,
    periodFrom,
    periodTo,
    rowCount: rows.length,
    qtyBase,
    originalCogsFils: originalBasisFils(rows),
    restatedCogsFils: rows.reduce(
      (sum, r) => sum + restatedCogsFils(r.qtyBase, input.newRateFils),
      0,
    ),
    varianceFils: posVariance + lossVariance,
    byMonth: [...monthMap.values()].sort((a, b) =>
      a.month.localeCompare(b.month),
    ),
    posCogsVarianceFils: posVariance,
    lossesVarianceFils: lossVariance,
    products: await productImpact(db, item.id, oldRateFils, input.newRateFils),
    overlaps: findOverlaps(candidate, applied).map((o) => ({
      ...o,
      narrowTo: narrowedStart(candidate, o.restatement),
    })),
  };
}

/**
 * Apply a restatement.
 *
 * `acceptOverlap` is the owner's decision, not a default: an overlapping
 * restatement is reported by the preview and this refuses to proceed until the
 * owner has said the new correction should win over the shared days. The
 * alternative is to narrow the period, which makes the overlap disappear.
 */
export async function applyRestatement(
  db: SupabaseClient,
  input: {
    inventoryItemId: string;
    newRateFils: number;
    periodFrom?: string | null;
    periodTo?: string | null;
    note?: string | null;
    /** Also switch the item to fixed costing at this rate, going forward. */
    setItemFixed?: boolean;
    acceptOverlap?: boolean;
  },
  actor: string,
): Promise<string> {
  const preview = await previewRestatement(db, input);

  if (preview.rowCount === 0) {
    throw new Error(
      `Nothing was consumed for ${preview.itemName} between ` +
        `${preview.periodFrom} and ${preview.periodTo}, so there is nothing ` +
        `to restate.`,
    );
  }
  if (preview.overlaps.length > 0 && !input.acceptOverlap) {
    const first = preview.overlaps[0];
    throw new Error(
      `This period already has a restatement over ` +
        `${first.overlap.periodFrom} to ${first.overlap.periodTo}. Either let ` +
        `this one replace it over those days, or start this one on ` +
        `${first.narrowTo ?? "a later date"} instead.`,
    );
  }

  return applyCostRestatement(db, {
    inventoryItemId: input.inventoryItemId,
    fromMethod: preview.fromMethod,
    toMethod: "fixed",
    oldRateFils: preview.oldRateFils,
    newRateFils: input.newRateFils,
    periodFrom: preview.periodFrom,
    periodTo: preview.periodTo,
    note: input.note ?? null,
    setItemFixed: input.setItemFixed === true,
    actor,
  });
}

/**
 * Reverse a restatement.
 *
 * Every row it touched is re-derived from its original cost and whichever
 * restatements remain applied — so reversing the middle of three overlapping
 * corrections leaves the other two in force over their own days, and reversing
 * all of them lands back on what the consumption actually cost.
 */
export async function reverseRestatement(
  db: SupabaseClient,
  id: string,
  actor: string,
): Promise<void> {
  const existing = await getRestatement(db, id);
  if (!existing) throw new Error("Restatement not found");
  if (existing.status !== "applied") {
    throw new Error("This restatement is not applied");
  }
  await reverseCostRestatement(db, id, actor);
}

export async function getRestatementsForItem(
  db: SupabaseClient,
  inventoryItemId: string,
): Promise<CostRestatement[]> {
  return listRestatementsForItem(db, inventoryItemId);
}

export async function getAllRestatements(
  db: SupabaseClient,
): Promise<CostRestatement[]> {
  return listAllRestatements(db);
}

/**
 * How the new rate changes the recipe cost of every product using the item.
 *
 * Recipe cost and product margin read the item's LIVE cost, not the ledger, so
 * they only move if the restatement also switches the item to fixed. Shown
 * regardless: the owner is deciding whether to do exactly that, and needs to
 * see what it would do to their menu margins.
 */
async function productImpact(
  db: SupabaseClient,
  inventoryItemId: string,
  oldRateFils: number,
  newRateFils: number,
): Promise<RestatementProductLine[]> {
  // Only the products that actually use the item, so this is not a read of
  // every recipe in the menu to find the handful that matter.
  const products = await listProductsUsingItem(db, inventoryItemId);
  const out: RestatementProductLine[] = [];
  for (const product of products) {
    const ingredients = await getRecipeIngredients(db, product.id);
    const qtyBase = ingredients
      .filter((i) => i.inventoryItemId === inventoryItemId)
      .reduce((sum, i) => sum + i.qtyBase, 0);
    if (qtyBase === 0) continue;
    const oldLine = Math.round(qtyBase * oldRateFils);
    const newLine = Math.round(qtyBase * newRateFils);
    out.push({
      productId: product.id,
      name: product.name,
      priceFils: product.priceFils,
      qtyBase,
      oldLineCostFils: oldLine,
      newLineCostFils: newLine,
      deltaFils: newLine - oldLine,
    });
  }
  return out.sort((a, b) => Math.abs(b.deltaFils) - Math.abs(a.deltaFils));
}

/** The variance a set of usage rows currently carries. Re-exported for reports. */
export function usageCostingVarianceFils(rows: InventoryUsage[]): number {
  return costingVarianceFils(rows);
}

function addDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
