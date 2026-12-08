import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { submitCount, reviewCount } from "@/services/inventory-count";
import { recordWorkerPurchase, approvePurchase } from "@/services/purchases";
import { getInventoryItem } from "@/repositories/inventory-items";
import { listUsageBySource } from "@/repositories/inventory-usage";
import { chainCounts, type ChainStep } from "./count-chain";

/**
 * The closed form has to agree with the code, or the historical preview is
 * fiction.
 *
 * `chainCounts` says a chain of corrected counts telescopes: each count's
 * variance is (counted − movements to its date) minus the same quantity for the
 * count before it. These tests run real counts through `reviewCount` against
 * real purchase and sales movements, then check the services booked exactly
 * what the formula predicts — which is what licenses using the formula over
 * production figures instead of replaying the whole ledger.
 */

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

function beans(over: Record<string, unknown> = {}) {
  return {
    id: "item-beans",
    name: "House Beans",
    category: null,
    base_unit: "g",
    stock_unit: "kg",
    base_per_stock: 1000,
    purchase_unit: "bag",
    units_per_purchase: 1,
    expiry: "not_needed",
    tracks_open: false,
    shelf_life_days: null,
    open_life_days: null,
    min_base_qty: 0,
    max_base_qty: null,
    safety_days: 0,
    supplier_id: null,
    stock_base_qty: 0,
    stock_value_fils: 0,
    last_unit_cost_fils: 0,
    default_cost_fils: 0,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
    ...over,
  };
}

function seed(items: Record<string, unknown>[]) {
  return makeFakeDb({
    inventory_items: items,
    inventory_items_worker: items.map((i) => ({ ...i })),
    inventory_cost_history: [],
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

/** A delivery that arrives on `on` and is approved straight away. */
async function delivery(f: FakeDb, on: string, bags: number, costFils: number) {
  const { purchase } = await recordWorkerPurchase(
    db(f),
    {
      purchasedOn: on,
      isPaid: false,
      mode: "supplier_delivery",
      items: [
        {
          inventoryItemId: "item-beans",
          purchaseQty: bags,
          unitCostFils: costFils,
        },
      ],
    },
    WORKER,
  );
  const lines = f.tables.purchase_items.filter(
    (l) => l.purchase_id === purchase.id,
  );
  await approvePurchase(
    db(f),
    purchase.id,
    {
      items: lines.map((l) => ({
        purchaseItemId: l.id as string,
        unitCostFils: Number(l.unit_cost_fils),
      })),
    },
    OWNER,
  );
}

/** A count submitted and approved on its own business date. */
async function count(f: FakeDb, on: string, countedKg: number) {
  vi.setSystemTime(new Date(`${on}T07:00:00Z`));
  const c = await submitCount(
    db(f),
    {
      effectiveOn: on,
      items: [{ inventoryItemId: "item-beans", countedStockQty: countedKg }],
    },
    WORKER,
  );
  await reviewCount(db(f), c.id, "approve", OWNER);
  return c.id;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("chainCounts agrees with the services", () => {
  /**
   * Three counts across three months, with deliveries between them, exactly
   * the shape of the six historical counts that have to be re-run in order.
   */
  it("predicts every variance in a three-count chain", async () => {
    const f = seed([beans()]);

    // 10 kg opening delivery in July, 6 kg more in August, 4 kg in September.
    await delivery(f, "2026-07-02", 10, 2000); // 10 000 g
    const c1 = await count(f, "2026-07-31", 9.4); // 600 g short
    await delivery(f, "2026-08-05", 6, 2000); // 6 000 g
    const c2 = await count(f, "2026-09-03", 15); // vs 9 400 + 6 000
    await delivery(f, "2026-09-20", 4, 2000); // 4 000 g
    const c3 = await count(f, "2026-10-03", 18.2);

    // The non-count movements to each count's date: only the deliveries.
    const steps: ChainStep[] = [
      {
        countId: c1,
        effectiveOn: "2026-07-31",
        countedBaseQty: 9400,
        nonCountBaseQtyToDate: 10_000,
      },
      {
        countId: c2,
        effectiveOn: "2026-09-03",
        countedBaseQty: 15_000,
        nonCountBaseQtyToDate: 16_000,
      },
      {
        countId: c3,
        effectiveOn: "2026-10-03",
        countedBaseQty: 18_200,
        nonCountBaseQtyToDate: 20_000,
      },
    ];
    const predicted = chainCounts(steps);

    // What the formula says.
    expect(predicted.map((p) => p.varianceBaseQty)).toEqual([
      -600, // 9 400 − 10 000
      -400, // 15 000 − (16 000 − 600)
      -800, // 18 200 − (20 000 − 1 000)
    ]);
    expect(predicted.map((p) => p.expectedBaseQty)).toEqual([
      10_000, 15_400, 19_000,
    ]);

    // What the services actually booked, count by count.
    for (const step of predicted) {
      const rows = await listUsageBySource(db(f), "count", step.countId);
      expect(rows).toHaveLength(1);
      // The usage ledger stores consumption, so a shortage is the sign flip.
      expect(rows[0].qtyBase).toBe(-step.varianceBaseQty);
    }

    // And the stock left is the last count plus nothing after it.
    const item = (await getInventoryItem(db(f), "item-beans"))!;
    expect(item.stockBaseQty).toBe(18_200);
  });

  it("predicts the stock left when movements follow the last count", async () => {
    const f = seed([beans()]);
    await delivery(f, "2026-07-02", 10, 2000);
    const c1 = await count(f, "2026-07-31", 9.4);
    // A delivery AFTER the last count must survive it — the bug being fixed
    // erased exactly this.
    await delivery(f, "2026-08-05", 6, 2000);

    const [predicted] = chainCounts([
      {
        countId: c1,
        effectiveOn: "2026-07-31",
        countedBaseQty: 9400,
        nonCountBaseQtyToDate: 10_000,
      },
    ]);
    expect(predicted.varianceBaseQty).toBe(-600);

    const item = (await getInventoryItem(db(f), "item-beans"))!;
    // counted + what moved after it.
    expect(item.stockBaseQty).toBe(9400 + 6000);
  });

  it("telescopes: each step depends only on its own date", () => {
    // The property the preview relies on. Whatever the earlier counted
    // figures were, the cumulative variance after count j is c_j − S_j.
    const steps: ChainStep[] = [
      {
        countId: "a",
        effectiveOn: "2026-07-31",
        countedBaseQty: 9400,
        nonCountBaseQtyToDate: 10_000,
      },
      {
        countId: "b",
        effectiveOn: "2026-09-03",
        countedBaseQty: 15_000,
        nonCountBaseQtyToDate: 16_000,
      },
      {
        countId: "c",
        effectiveOn: "2026-10-03",
        countedBaseQty: 18_200,
        nonCountBaseQtyToDate: 20_000,
      },
    ];
    for (const r of chainCounts(steps)) {
      expect(r.cumulativeVarianceBaseQty).toBe(
        r.countedBaseQty - r.nonCountBaseQtyToDate,
      );
    }
  });

  it("handles an item that appears in only some of the counts", async () => {
    // The Oct 8 count has a single line. An item counted in July and October
    // but not September must chain across the gap.
    const steps: ChainStep[] = [
      {
        countId: "jul",
        effectiveOn: "2026-07-31",
        countedBaseQty: 500,
        nonCountBaseQtyToDate: 800,
      },
      {
        countId: "oct",
        effectiveOn: "2026-10-03",
        countedBaseQty: 1200,
        nonCountBaseQtyToDate: 2000,
      },
    ];
    const [jul, oct] = chainCounts(steps);
    expect(jul.varianceBaseQty).toBe(-300);
    // Expected at October = 2000 movements − the 300 already written off.
    expect(oct.expectedBaseQty).toBe(1700);
    expect(oct.varianceBaseQty).toBe(-500);
  });

  it("gives a single count its plain variance", () => {
    const [only] = chainCounts([
      {
        countId: "one",
        effectiveOn: "2026-12-04",
        countedBaseQty: 8570,
        nonCountBaseQtyToDate: 12_245,
      },
    ]);
    expect(only.varianceBaseQty).toBe(-3675);
  });

  it("returns nothing for an item that was never counted", () => {
    expect(chainCounts([])).toEqual([]);
  });
});
