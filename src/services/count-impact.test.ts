import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { submitCount, reviewCount, reconcileCount } from "./inventory-count";
import {
  recordWorkerPurchase,
  rejectPurchase,
  updatePurchase,
} from "./purchases";
import { logWaste, reviewWaste, deleteOwnWaste } from "./waste";
import {
  describeCountImpact,
  CountImpactError,
  COUNT_IMPACT_UNCONFIRMED,
} from "./count-impact";
import { getInventoryItem } from "@/repositories/inventory-items";
import {
  updateInventoryCountItemExclusion,
  getInventoryCountItems,
} from "@/repositories/inventory-counts";

/**
 * The pending-delivery hazard, and the warning that closes it.
 *
 * A count folds pending work into the position it is measured against, because
 * the goods are on the shelf (or already gone) and the worker counted them that
 * way. That is what makes approval order irrelevant — but it ties the count to
 * the pending record. Change the record afterwards and the count's variance was
 * measured against a position that never happened, and before this nothing said
 * so.
 *
 * The owner's own figures, used throughout: 10 L of milk on the books, a 12 L
 * delivery the worker entered and the owner has not approved, the worker counts
 * 21 L. Expected 22 L, so the count books a 1 L shortage and leaves the shelf
 * at 9 L — right, because the delivery is about to add 12.
 */

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

const COUNT_DAY = "2026-12-01";

/** Milk: 1 case = 12 L = 12 000 ml. 10 L on the books at 0.500 fils/ml. */
function milk(over: Record<string, unknown> = {}) {
  return {
    id: "item-milk",
    name: "Fresh Milk",
    category: null,
    base_unit: "ml",
    stock_unit: "L",
    base_per_stock: 1000,
    purchase_unit: "case",
    units_per_purchase: 12,
    expiry: "not_needed",
    tracks_open: false,
    shelf_life_days: null,
    open_life_days: null,
    min_base_qty: 0,
    max_base_qty: null,
    safety_days: 0,
    supplier_id: null,
    stock_base_qty: 10_000,
    stock_value_fils: 5000,
    last_unit_cost_fils: 0.5,
    default_cost_fils: 0,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    ...over,
  };
}

function seed(items: Record<string, unknown>[] = [milk()]) {
  return makeFakeDb({
    inventory_items: items,
    inventory_items_worker: items.map((i) => ({ ...i })),
    inventory_cost_history: items.map((i, n) => ({
      seq: n + 1,
      inventory_item_id: i.id,
      occurred_on: "2026-11-01",
      source_type: "opening",
      source_id: null,
      qty_delta: i.stock_base_qty,
      value_delta: i.stock_value_fils,
      qty_after: i.stock_base_qty,
      value_after: i.stock_value_fils,
      avg_after: 0.5,
      unit_cost_fils: null,
      note: null,
    })),
    inventory_usage: [],
    inventory_counts: [],
    inventory_count_items: [],
    purchases: [],
    purchase_items: [],
    waste_logs: [],
    cash_movements: [],
    profiles: [{ id: WORKER, display_name: "Sara" }],
  });
}

/** The worker enters a delivery of `cases` cases, arrived on `on`, left pending. */
async function pendingDelivery(f: FakeDb, on: string, cases = 1) {
  const p = await recordWorkerPurchase(
    db(f),
    {
      purchasedOn: on,
      isPaid: false,
      mode: "supplier_delivery",
      items: [
        {
          inventoryItemId: "item-milk",
          purchaseQty: cases,
          unitCostFils: 600,
        },
      ],
    },
    WORKER,
  );
  return p.purchase.id;
}

/** A count of `litres`, approved. */
async function approvedCount(f: FakeDb, litres: number, on = COUNT_DAY) {
  const c = await submitCount(
    db(f),
    {
      effectiveOn: on,
      items: [{ inventoryItemId: "item-milk", countedStockQty: litres }],
    },
    WORKER,
  );
  await reviewCount(db(f), c.id, "approve", OWNER);
  return c.id;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a change to a pending record that an approved count folded in", () => {
  it("names the count, the item and how far the shelf will be out", async () => {
    const f = seed();
    // The delivery arrived the day before the count, so it was unambiguously
    // on the shelf.
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    const countId = await approvedCount(f, 21);

    // Where the count left it: 9 L, because 12 are about to land.
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      9000,
    );

    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });

    expect(impact.counts).toHaveLength(1);
    const [count] = impact.counts;
    expect(count.countId).toBe(countId);
    expect(count.effectiveOn).toBe(COUNT_DAY);
    expect(count.lines).toHaveLength(1);

    const [line] = count.lines;
    expect(line.itemName).toBe("Fresh Milk");
    expect(line.foldedBaseQty).toBe(12_000);
    expect(line.remainingBaseQty).toBe(0);
    // The whole delivery: the shelf will sit 12 L below what was counted.
    expect(line.correctionBaseQty).toBe(12_000);
    expect(line.correctionStockQty).toBe(12);
    // Priced at the item's average, 0.500 fils/ml.
    expect(line.correctionValueFils).toBe(6000);
    expect(count.netCorrectionValueFils).toBe(6000);
    // Dated before the count, so there is no judgement to make.
    expect(line.sameDay).toBe(false);
    expect(impact.anySameDay).toBe(false);
  });

  it("refuses the rejection until the owner confirms, and writes nothing", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    await expect(rejectPurchase(db(f), purchaseId)).rejects.toThrow(
      COUNT_IMPACT_UNCONFIRMED,
    );
    // Still pending: the refusal came before any write.
    expect(f.tables.purchases[0].status).toBe("needs_review");

    // The error carries the counts, so the page can show them.
    const err = await rejectPurchase(db(f), purchaseId).catch((e) => e);
    expect(err).toBeInstanceOf(CountImpactError);
    expect((err as CountImpactError).impact.counts).toHaveLength(1);
  });

  it("goes ahead once confirmed, and the re-run recovers the counted figure", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    const countId = await approvedCount(f, 21);

    await rejectPurchase(db(f), purchaseId, { confirmCountImpact: true });
    expect(f.tables.purchases[0].status).toBe("voided");

    /*
     * This is the hazard, now visible instead of silent: the worker counted
     * 21 L and the shelf says 9 L, because the 12 L the count was told to
     * expect never landed.
     */
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      9000,
    );

    // The remedy, through the existing correction machinery.
    await reconcileCount(db(f), countId, OWNER);

    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      21_000,
    );
    // And the count now reads as the overage it really was: 10 on the books,
    // 21 on the shelf.
    const [line] = await getInventoryCountItems(db(f), countId);
    expect(line.countedBaseQty).toBe(21_000);
    expect(line.varianceBaseQty).toBe(11_000);

    // Nothing left to warn about.
    const after = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });
    expect(after.counts).toEqual([]);
  });

  it("measures an edit by the difference, not the whole delivery", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30", 1); // 12 L
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    // The owner corrects it to half a case: 6 L.
    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "edit",
      baseQtyByItem: new Map([["item-milk", 6000]]),
    });
    expect(impact.counts[0].lines[0].correctionBaseQty).toBe(6000);
    expect(impact.counts[0].lines[0].remainingBaseQty).toBe(6000);
  });

  it("treats moving the delivery past the count as removing it", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    // Same quantity, later date: the shelf that was counted never held it.
    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "edit",
      baseQtyByItem: new Map([["item-milk", 12_000]]),
      effectiveOn: "2026-12-02",
    });
    expect(impact.counts[0].lines[0].correctionBaseQty).toBe(12_000);
  });

  it("flags a delivery dated on the count's own day, where the answer is a judgement", async () => {
    const f = seed();
    await pendingDelivery(f, COUNT_DAY);
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });
    expect(impact.counts[0].lines[0].sameDay).toBe(true);
    expect(impact.anySameDay).toBe(true);
  });

  it("blocks editing the purchase too, by the same measure", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    const edit = {
      purchasedOn: "2026-11-30",
      isPaid: false,
      mode: "supplier_delivery" as const,
      items: [
        {
          inventoryItemId: "item-milk",
          purchaseQty: 0.5,
          unitCostFils: 600,
        },
      ],
    };
    await expect(
      updatePurchase(db(f), purchaseId, edit, OWNER),
    ).rejects.toThrow(COUNT_IMPACT_UNCONFIRMED);
    /*
     * Nothing was asked of the database. The edit's own writes all happen
     * inside `update_purchase_with_effects`, so "no RPC" IS "nothing written" —
     * the check runs with the other reasons an edit can be refused, before any
     * of it is handed over.
     */
    expect(
      f.rpcCalls.filter((c) => c.fn === "update_purchase_with_effects"),
    ).toEqual([]);

    await updatePurchase(db(f), purchaseId, edit, OWNER, {
      confirmCountImpact: true,
    });
    const [applied] = f.rpcCalls.filter(
      (c) => c.fn === "update_purchase_with_effects",
    );
    // Half a case: 0.5 x 12 units x 1000 ml.
    expect(
      (applied.args.p_lines as Record<string, unknown>[]).map((l) =>
        Number(l.base_qty),
      ),
    ).toEqual([6000]);
  });
});

describe("what is deliberately NOT flagged", () => {
  it("a delivery dated after the count", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-12-02");
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });
    expect(impact.counts).toEqual([]);
    // So rejecting it needs no confirmation.
    await rejectPurchase(db(f), purchaseId);
    expect(f.tables.purchases[0].status).toBe("voided");
  });

  it("a delivery entered after the count was approved", async () => {
    const f = seed();
    // The count is approved first, with nothing pending.
    await approvedCount(f, 21);
    // Only then is a delivery backdated into the count's period. The count
    // never measured against it, so rejecting it owes the count nothing.
    vi.setSystemTime(new Date("2026-12-05T09:00:00Z"));
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;

    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });
    expect(impact.counts).toEqual([]);
  });

  it("a count still waiting for review", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 21 }],
      },
      WORKER,
    );

    // It has booked nothing, and will be measured afresh when it is approved.
    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });
    expect(impact.counts).toEqual([]);
  });

  it("a line the owner has excluded from the reports", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    const countId = await approvedCount(f, 21);

    const [line] = await getInventoryCountItems(db(f), countId);
    await updateInventoryCountItemExclusion(db(f), line.id, {
      excludedAt: "2026-12-04T00:00:00Z",
      excludedBy: OWNER,
      keptStock: true,
    });

    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "remove",
    });
    expect(impact.counts).toEqual([]);
  });

  it("an edit that changes nothing the count depended on", async () => {
    const f = seed();
    await pendingDelivery(f, "2026-11-30");
    const purchaseId = f.tables.purchases[0].id as string;
    await approvedCount(f, 21);

    // Same quantity, same date — only the cost moved, which the expected
    // position never used.
    const impact = await describeCountImpact(db(f), "purchase", purchaseId, {
      action: "edit",
      baseQtyByItem: new Map([["item-milk", 12_000]]),
      effectiveOn: "2026-11-30",
    });
    expect(impact.counts).toEqual([]);
  });
});

describe("pending waste works the same way, in the other direction", () => {
  it("warns that rejecting it leaves the shelf overstated", async () => {
    const f = seed();
    // 2 L poured away on the 30th, logged and left pending.
    const waste = await logWaste(
      db(f),
      {
        inventoryItemId: "item-milk",
        stockQty: 2,
        reason: "spoilage",
        effectiveOn: "2026-11-30",
      },
      WORKER,
    );
    /*
     * The milk was already gone when the shelf was counted, so the expected
     * position is 10 - 2 = 8 L. The worker counts 8: no variance, nothing
     * booked, and approving the waste takes the 2 L off once.
     */
    await approvedCount(f, 8);
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      10_000,
    );

    const impact = await describeCountImpact(db(f), "waste", waste.id, {
      action: "remove",
    });
    const [line] = impact.counts[0].lines;
    // Waste folds in negative: goods gone, not goods arriving.
    expect(line.foldedBaseQty).toBe(-2000);
    // Negative correction: the shelf will be left 2 L too HIGH.
    expect(line.correctionBaseQty).toBe(-2000);
    expect(line.correctionValueFils).toBe(-1000);

    await expect(
      reviewWaste(db(f), waste.id, "reject", OWNER),
    ).rejects.toThrow(COUNT_IMPACT_UNCONFIRMED);
    expect(f.tables.waste_logs[0].status).toBe("needs_review");
  });

  it("refuses a worker's own delete without showing them any figures", async () => {
    const f = seed();
    const waste = await logWaste(
      db(f),
      {
        inventoryItemId: "item-milk",
        stockQty: 2,
        reason: "spoilage",
        effectiveOn: "2026-11-30",
      },
      WORKER,
    );
    await approvedCount(f, 8);

    /*
     * A worker cannot be shown the consequence (no financial data) and cannot
     * re-run a count, so their own pending entry stays and they are told who
     * can remove it. The narrowest restriction that keeps the books honest.
     */
    const err = await deleteOwnWaste(db(f), waste.id, WORKER).catch((e) => e);
    expect(err.message).toContain("ask the owner");
    expect(err.message).not.toMatch(/\d/);
    expect(f.tables.waste_logs).toHaveLength(1);
  });

  it("still lets a worker delete an entry no approved count depended on", async () => {
    const f = seed();
    const waste = await logWaste(
      db(f),
      { inventoryItemId: "item-milk", stockQty: 2, reason: "spoilage" },
      WORKER,
    );
    await deleteOwnWaste(db(f), waste.id, WORKER);
    expect(f.tables.waste_logs).toHaveLength(0);
  });
});
