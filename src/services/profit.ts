import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  ProfitReport,
  RevenueMethodLine,
  RevenuePlatformLine,
  CogsProductLine,
  CogsGroupLine,
  CogsItemLine,
} from "@/types/reports";
import type { Period } from "@/lib/dates";
import { listApprovedClosingsBetween, listDeliveryLinesForClosings } from "@/repositories/daily-closing";
import { listDeliveryPlatforms } from "@/repositories/delivery-platforms";
import { listUsageBetween } from "@/repositories/inventory-usage";
import {
  listDeductedImportsBetween,
  listLiveImportsBetween,
  listSalesRowsForImports,
} from "@/repositories/pos-imports";
import { cogsCoverageOf } from "@/lib/calculations/cogs-coverage";
import { listProducts } from "@/repositories/products";
import { listInventoryItems } from "@/repositories/inventory-items";
import { listApprovedComplimentaryBetween } from "@/repositories/complimentary";
import { listExpensesBetween } from "@/repositories/expenses";
import { listAutoSettlementsBetween } from "@/repositories/settlements";
import { listCommissionEntriesOverlapping } from "@/repositories/settlement-payments";
import type { SettlementPayment } from "@/types/money";
import { listPlMovementsBetween } from "@/repositories/cash-movements";
import {
  apportionToPeriod,
  paymentWindow,
} from "@/lib/calculations/fee-apportionment";
import {
  feeReachesPl,
  type FeeKind,
} from "@/lib/calculations/settlement-fees";
import {
  costingVarianceFils,
  effectiveCogsFils,
} from "@/lib/calculations/cost-restatement";

function daysBetween(fromInclusive: string, toExclusive: string): number {
  const from = new Date(`${fromInclusive}T00:00:00Z`).getTime();
  const to = new Date(`${toExclusive}T00:00:00Z`).getTime();
  return Math.max(0, Math.round((to - from) / 86_400_000));
}

/**
 * The full P&L for one period. Revenue comes from approved Daily Closings (the
 * official revenue record); COGS from the inventory usage ledger (POS
 * deductions); losses from waste + count shrinkage; fees from the configured
 * delivery commission accrued per day plus recorded card/BenefitPay fee
 * entries; plus any cash movements the owner marked as affecting P&L.
 *
 * Complimentary cost is an attribution INSIDE POS COGS (those items were
 * already deducted by the POS import) — it is displayed but never subtracted
 * from profit a second time.
 */
export async function getProfitReport(
  db: SupabaseClient,
  period: Period,
): Promise<ProfitReport> {
  const { fromInclusive, toExclusive, toInclusive } = period;

  const [
    closings,
    platforms,
    usage,
    imports,
    products,
    items,
    compLogs,
    expenses,
    autoSettlements,
    commissionEntries,
    plMovements,
    liveImports,
  ] = await Promise.all([
    listApprovedClosingsBetween(db, fromInclusive, toExclusive),
    listDeliveryPlatforms(db),
    listUsageBetween(db, fromInclusive, toExclusive),
    listDeductedImportsBetween(db, fromInclusive, toExclusive),
    listProducts(db),
    listInventoryItems(db),
    listApprovedComplimentaryBetween(db, fromInclusive, toExclusive),
    listExpensesBetween(db, fromInclusive, toExclusive),
    listAutoSettlementsBetween(db, fromInclusive, toExclusive),
    listCommissionEntriesOverlapping(db, fromInclusive, toExclusive),
    listPlMovementsBetween(db, fromInclusive, toExclusive),
    listLiveImportsBetween(db, fromInclusive, toExclusive),
  ]);

  // ---- Revenue (approved Daily Closings) ----------------------------------
  const sum = (ns: number[]) => ns.reduce((s, n) => s + n, 0);

  const methods: RevenueMethodLine[] = [
    {
      key: "cash",
      label: "Cash",
      salesFils: sum(closings.map((c) => c.cashSalesFils)),
      orders: sum(closings.map((c) => c.cashOrders)),
    },
    {
      key: "card",
      label: "Card",
      salesFils: sum(closings.map((c) => c.cardSalesFils)),
      orders: sum(closings.map((c) => c.cardOrders)),
    },
    {
      key: "benefitpay",
      label: "BenefitPay",
      salesFils: sum(closings.map((c) => c.benefitpaySalesFils)),
      orders: sum(closings.map((c) => c.benefitpayOrders)),
    },
    {
      key: "delivery",
      label: "Delivery apps",
      salesFils: sum(closings.map((c) => c.deliverySalesFils)),
      orders: 0, // filled from platform lines below
    },
  ];

  const deliveryLines = await listDeliveryLinesForClosings(
    db,
    closings.map((c) => c.id),
  );
  const platformNames = new Map(platforms.map((p) => [p.id, p.name]));
  const platformAgg = new Map<string, RevenuePlatformLine>();
  for (const line of deliveryLines) {
    const agg = platformAgg.get(line.platformId) ?? {
      platformId: line.platformId,
      name: platformNames.get(line.platformId) ?? "Unknown platform",
      salesFils: 0,
      orders: 0,
    };
    agg.salesFils += line.salesFils;
    agg.orders += line.orders;
    platformAgg.set(line.platformId, agg);
  }
  const deliveryPlatforms = [...platformAgg.values()].sort(
    (a, b) => b.salesFils - a.salesFils,
  );
  methods[3].orders = sum(deliveryPlatforms.map((p) => p.orders));

  const revenue = {
    netSalesFils: sum(closings.map((c) => c.netSalesFils)),
    // Displayed only, and NOT subtracted: `netSalesFils` is the sum of
    // tendered amounts, so the discount is already out of it. See the field's
    // doc comment on `RevenueReport`. Tested in profit.test.ts — two periods
    // that differ only in discount must report the same net profit.
    discountFils: sum(closings.map((c) => c.discountFils)),
    totalOrders: sum(closings.map((c) => c.totalOrders)),
    methods,
    deliveryPlatforms,
    // Only days that were actually counted. A day with no count has a null
    // variance and contributes nothing — previously those days stored 0 and a
    // zero that meant "not measured" was being added up as though it were.
    // Displayed only: cash variance is not in the profit rollup. Posting it
    // would require deciding a shortage is a loss, which is the owner's call
    // through a reconciliation, not an arithmetic side effect.
    cashVarianceFils: sum(
      closings
        .map((c) => c.cashVarianceFils)
        .filter((v): v is number => v !== null),
    ),
    countedClosingsCount: closings.filter((c) => c.cashVarianceFils !== null)
      .length,
    closingsCount: closings.length,
    daysInPeriod: daysBetween(fromInclusive, toExclusive),
  };

  /*
   * ---- COGS (usage ledger, POS deductions only) --------------------------
   *
   * `effectiveCogsFils` everywhere, never `u.cogsFils` directly — requirement 2.
   * A restatement that is applied IS the cost from then on, on this page, not
   * in a side report: COALESCE(restated_cogs_fils, cogs_fils) is the one source
   * of truth.
   *
   * The difference from the original basis is reported as `costingVarianceFils`
   * below and is NEVER subtracted again (requirement 7). The restated cost
   * already carries the whole effect, so deducting the variance too would
   * double-count the correction — `profit.test.ts` asserts
   * netProfit(restated) − netProfit(original) === costingVariance, which fails
   * the moment anything here reaches past `effectiveCogsFils`.
   */
  const posUsage = usage.filter((u) => u.sourceType === "pos_import");
  const cogsTotalFils = sum(posUsage.map(effectiveCogsFils));

  const productNames = new Map(products.map((p) => [p.id, p.name]));
  const itemById = new Map(items.map((i) => [i.id, i]));

  // Units sold + sale amounts per product, from the period's POS sales rows.
  const salesRows = await listSalesRowsForImports(
    db,
    imports.map((i) => i.id),
  );
  const soldByProduct = new Map<string, { units: number; salesFils: number }>();
  for (const row of salesRows) {
    if (!row.productId || row.status !== "mapped") continue;
    const agg = soldByProduct.get(row.productId) ?? { units: 0, salesFils: 0 };
    agg.units += row.qtySold;
    agg.salesFils += row.amountFils;
    soldByProduct.set(row.productId, agg);
  }

  const byProductMap = new Map<string, CogsProductLine>();
  const byGroupMap = new Map<string, CogsGroupLine>();
  const byItemMap = new Map<string, CogsItemLine>();
  let unattributedFils = 0;

  for (const u of posUsage) {
    if (u.productId) {
      const line = byProductMap.get(u.productId) ?? {
        productId: u.productId,
        name: productNames.get(u.productId) ?? "Deleted product",
        groupName: u.productGroupName ?? "Ungrouped",
        unitsSold: soldByProduct.get(u.productId)?.units ?? 0,
        salesFils: soldByProduct.get(u.productId)?.salesFils ?? 0,
        cogsFils: 0,
      };
      line.cogsFils += effectiveCogsFils(u);
      byProductMap.set(u.productId, line);
    } else {
      unattributedFils += effectiveCogsFils(u);
    }

    const groupName = u.productId
      ? (u.productGroupName ?? "Ungrouped")
      : "Unattributed (before per-product tracking)";
    const group = byGroupMap.get(groupName) ?? { name: groupName, cogsFils: 0 };
    group.cogsFils += effectiveCogsFils(u);
    byGroupMap.set(groupName, group);

    const item = itemById.get(u.inventoryItemId);
    const itemLine = byItemMap.get(u.inventoryItemId) ?? {
      inventoryItemId: u.inventoryItemId,
      name: item?.name ?? "Deleted item",
      baseUnit: item?.baseUnit ?? "",
      qtyBase: 0,
      cogsFils: 0,
    };
    itemLine.qtyBase += u.qtyBase;
    itemLine.cogsFils += effectiveCogsFils(u);
    byItemMap.set(u.inventoryItemId, itemLine);
  }

  const cogs = {
    totalFils: cogsTotalFils,
    byProduct: [...byProductMap.values()].sort((a, b) => b.cogsFils - a.cogsFils),
    byGroup: [...byGroupMap.values()].sort((a, b) => b.cogsFils - a.cogsFils),
    byItem: [...byItemMap.values()].sort((a, b) => b.cogsFils - a.cogsFils),
    unattributedFils,
    complimentaryCostFils: sum(compLogs.map((l) => l.costFils)),
    complimentaryValueFils: sum(compLogs.map((l) => l.amountFils)),
    complimentaryCount: compLogs.length,
    importsCount: imports.length,
  };

  // ---- Losses (waste + count shrinkage, from the ledger) ------------------
  // Deliberately keyed on sourceType, NOT usage_class. Stock the owner
  // reclassified as "used" or "sold" still left the shelf and must still be
  // subtracted from profit — reclassification only moves value between the
  // Losses report's buckets, so net profit is unchanged by it.
  const wasteFils = sum(
    usage.filter((u) => u.sourceType === "waste").map(effectiveCogsFils),
  );
  const countShrinkFils = sum(
    usage.filter((u) => u.sourceType === "count").map(effectiveCogsFils),
  );
  const losses = {
    wasteFils,
    countShrinkFils,
    totalFils: wasteFils + countShrinkFils,
  };

  // ---- Expenses by category -----------------------------------------------
  const byCategory = new Map<string, number>();
  for (const e of expenses) {
    for (const line of e.lines) {
      byCategory.set(
        line.category,
        (byCategory.get(line.category) ?? 0) + line.amountFils,
      );
    }
  }
  const expensesByCategory = [...byCategory.entries()]
    .map(([category, amountFils]) => ({ category, amountFils }))
    .sort((a, b) => b.amountFils - a.amountFils);
  const expensesTotalFils = sum(expenses.map((e) => e.totalFils));

  // ---- Fees ----------------------------------------------------------------
  // Delivery: the configured commission accrued per sales day (the "should
  // have" side of the settlement ledger). Card/BenefitPay have no configured
  // rate, so their cost is the recorded commission entries; recorded DELIVERY
  // entries are excluded here to avoid double-counting the accrual.
  // The ACCRUED commission, never the figure learned at receipt. They used to
  // share one column, and confirming a payout overwrote the accrual with a
  // value that was normally 0 — so a closed month's commission expense
  // disappeared and its profit rose, months after the fact.
  const deliveryCommissionFils = sum(
    autoSettlements
      .filter((s) => s.channel === "delivery")
      .map((s) => s.accruedFeeFils ?? 0),
  );
  // A recorded fee reaches the P&L unless it is a per-order commission on a
  // delivery platform, where the accrual above already carries the same money.
  // The rule used to be about the CHANNEL — every delivery entry was dropped —
  // so a Talabat subscription, a marketing fee or a discount the shop funded
  // reduced profit by nothing. 236,392 fils of recorded Talabat and Beanz
  // charges were invisible for exactly that reason.
  //
  // Each surviving fee is then apportioned over the days of its invoice period,
  // so the part belonging to THIS period is what the period carries.
  const plFees = commissionEntries.filter((c) =>
    feeReachesPl(c.channel, c.feeKind),
  );
  const inPeriod = (c: SettlementPayment) =>
    apportionToPeriod(c.amountFils, paymentWindow(c), period);

  const recordedFeesFils = sum(plFees.map(inPeriod));

  // Broken out so the owner can see WHICH charges these are. The same figure,
  // grouped — not an extra deduction.
  const byKind = new Map<FeeKind, number>();
  for (const c of plFees) {
    if (!c.feeKind) continue;
    const share = inPeriod(c);
    if (share === 0) continue;
    byKind.set(c.feeKind, (byKind.get(c.feeKind) ?? 0) + share);
  }
  const recordedFeesByKind = [...byKind.entries()]
    .map(([kind, amountFils]) => ({ kind, amountFils }))
    .sort((a, b) => b.amountFils - a.amountFils);

  // What was recorded but deliberately not deducted, because the accrual has
  // it. Shown so a reader who adds the platform's statement up by hand can see
  // where the difference went, instead of concluding a charge was missed.
  const reconcilingOnlyFils = sum(
    commissionEntries
      .filter((c) => !feeReachesPl(c.channel, c.feeKind))
      .map(inPeriod),
  );

  /*
   * The same two fee sources, kept per platform and per channel so a
   * per-channel view can be built WITHOUT re-deriving which fees count. Any
   * second filtering would be a second chance to disagree with this one, and
   * the whole point of requirement 7 is that there is one answer.
   *
   * Both lists sum back to their totals above, which the channel tests assert.
   */
  const accruedMap = new Map<string, number>();
  for (const sm of autoSettlements) {
    if (sm.channel !== "delivery") continue;
    const key = sm.platform ?? "Delivery";
    accruedMap.set(key, (accruedMap.get(key) ?? 0) + (sm.accruedFeeFils ?? 0));
  }
  const accruedByPlatform = [...accruedMap.entries()]
    .map(([platform, feeFils]) => ({ platform, feeFils }))
    .filter((a) => a.feeFils !== 0)
    .sort((a, b) => b.feeFils - a.feeFils);

  const recordedFeeShares = plFees
    .map((c) => ({
      channel: c.channel,
      platform: c.platform ?? null,
      feeFils: inPeriod(c),
    }))
    .filter((f) => f.feeFils !== 0);

  const fees = {
    deliveryCommissionFils,
    recordedFeesFils,
    recordedFeesByKind,
    reconcilingOnlyFils,
    accruedByPlatform,
    recordedFeeShares,
    totalFils: deliveryCommissionFils + recordedFeesFils,
  };

  // ---- Other P&L movements (owner-marked; excludes expense postings) ------
  const otherMovements = plMovements.filter((m) => m.sourceType !== "expense");
  const inFils = sum(
    otherMovements.filter((m) => m.direction === "in").map((m) => m.amountFils),
  );
  const outFils = sum(
    otherMovements.filter((m) => m.direction === "out").map((m) => m.amountFils),
  );
  const otherPl = { inFils, outFils, netFils: inFils - outFils };

  /*
   * ---- Costing variance — a reconciliation line, never a deduction ---------
   *
   * What the applied restatements changed, so the owner can see the effect and
   * tie this page back to the basis the consumption was originally recorded on.
   * Positive = the corrected basis costs less, so profit is that much better.
   *
   * It is reported and NOT used in any arithmetic below. The restated cost in
   * `effectiveCogsFils` is already the whole correction; subtracting the
   * variance as well would apply it twice (requirement 7).
   */
  const restatedRows = usage.filter((u) => u.restatementId !== null);
  const costing = {
    varianceFils: costingVarianceFils(usage),
    restatedRowCount: restatedRows.length,
    restatedItemCount: new Set(restatedRows.map((u) => u.inventoryItemId)).size,
    /** What the same period cost on the basis it was originally recorded on. */
    originalCogsFils: sum(
      usage
        .filter((u) => u.sourceType === "pos_import")
        .map((u) => u.originalCogsFils ?? u.cogsFils),
    ),
    originalLossesFils: sum(
      usage
        .filter((u) => u.sourceType !== "pos_import")
        .map((u) => u.originalCogsFils ?? u.cogsFils),
    ),
  };

  // ---- Rollup ---------------------------------------------------------------
  const grossProfitFils = revenue.netSalesFils - cogs.totalFils;
  const netProfitFils =
    grossProfitFils -
    expensesTotalFils -
    fees.totalFils -
    losses.totalFils +
    otherPl.netFils;

  /*
   * Does each day of revenue have its cost behind it? The report's own figures
   * cannot say: a day whose POS file never deducted contributes revenue and no
   * COGS, and the arithmetic is as consistent as ever. Computed here rather
   * than on the page because the page must not do accounting (CLAUDE.md), and
   * from reads this function already does plus one more.
   */
  const coverage = cogsCoverageOf({
    closings: closings.map((c) => ({
      reportDate: c.reportDate,
      netSalesFils: c.netSalesFils,
      totalOrders: c.totalOrders,
    })),
    imports: liveImports.map((i) => ({
      reportDate: i.reportDate,
      inventoryDeducted: i.inventoryDeducted,
    })),
    usage: usage.map((u) => ({
      occurredOn: u.occurredOn,
      sourceType: u.sourceType,
      cogsFils: effectiveCogsFils(u),
    })),
  });

  return {
    fromInclusive,
    toInclusive,
    revenue,
    coverage,
    cogs,
    losses,
    costing,
    expensesTotalFils,
    expensesByCategory,
    fees,
    otherPl,
    summary: {
      netSalesFils: revenue.netSalesFils,
      cogsFils: cogs.totalFils,
      grossProfitFils,
      expensesFils: expensesTotalFils,
      feesFils: fees.totalFils,
      lossesFils: losses.totalFils,
      otherPlNetFils: otherPl.netFils,
      netProfitFils,
      /*
       * Display only. The identity that keeps it honest:
       *   netProfitFils − netProfitOnOriginalBasisFils === costingVarianceFils
       * Asserted in profit.test.ts. If it ever fails, the variance has been
       * applied twice somewhere, or a read path has gone past
       * `effectiveCogsFils` to the raw column.
       */
      costingVarianceFils: costing.varianceFils,
      netProfitOnOriginalBasisFils: netProfitFils - costing.varianceFils,
    },
  };
}
