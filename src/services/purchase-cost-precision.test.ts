import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { recordWorkerPurchase, approvePurchase } from "./purchases";
import { bhdRateToFils } from "@/lib/calculations/currency";
import { purchaseApproveSchema } from "@/lib/validators/inventory";

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * The cost of ONE purchase unit is routinely a fraction of a fil — lids at
 * 0.00533 BHD/pc are 5.33 fils/pc. Rounding that to a whole fil understated a
 * 1000-piece delivery by 6% (5.000 BHD instead of 5.330).
 */
function item(over: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    name: "8oz Flat Lids",
    category: null,
    base_unit: "pc",
    stock_unit: "pc",
    base_per_stock: 1,
    purchase_unit: "pc",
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
    default_cost_fils: 0,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    ...over,
  };
}

const seed = (over: Record<string, unknown> = {}) => ({
  inventory_items: [item(over)],
  inventory_items_worker: [item(over)],
});

/** Worker logs a supplier delivery (no cost); owner approves at `unitCostBhd`. */
async function deliverAndApprove(
  f: FakeDb,
  purchaseQty: number,
  unitCostBhd: number,
) {
  const { purchase } = await recordWorkerPurchase(
    db(f),
    {
      mode: "supplier_delivery",
      isPaid: false,
      items: [{ inventoryItemId: "item-1", purchaseQty, unitCostFils: 0 }],
    },
    WORKER,
  );

  const line = f.tables.purchase_items.find(
    (pi) => pi.purchase_id === purchase.id,
  )!;

  await approvePurchase(
    db(f),
    purchase.id,
    {
      items: [
        {
          purchaseItemId: line.id as string,
          unitCostFils: bhdRateToFils(unitCostBhd),
        },
      ],
    },
    OWNER,
  );

  return { purchaseId: purchase.id };
}

describe("sub-fil purchase unit costs", () => {
  it("costs 1000 pc at 0.00533 BHD as 5.330, not 5.000", async () => {
    const f = makeFakeDb(seed());

    const { purchaseId } = await deliverAndApprove(f, 1000, 0.00533);

    const line = f.tables.purchase_items[0];
    // 5.33 fils/pc x 1000 pc = 5330 fils = 5.330 BHD.
    expect(Number(line.unit_cost_fils)).toBe(5.33);
    expect(Number(line.line_total_fils)).toBe(5330);

    const purchase = f.tables.purchases.find((p) => p.id === purchaseId)!;
    expect(Number(purchase.total_fils)).toBe(5330);
  });

  it("keeps a cheap liquid rate instead of collapsing it to 0 or 1 fil", async () => {
    // Milk at 0.00054 BHD/ml = 0.54 fils/ml. Rounding to a whole fil would
    // either zero it out or nearly double it.
    const f = makeFakeDb(
      seed({ base_unit: "ml", stock_unit: "ml", purchase_unit: "ml" }),
    );

    await deliverAndApprove(f, 12000, 0.00054);

    const line = f.tables.purchase_items[0];
    expect(Number(line.unit_cost_fils)).toBe(0.54);
    expect(Number(line.line_total_fils)).toBe(6480); // 6.480 BHD
  });

  it("lands stock so the weighted-average cost reads back the entered rate", async () => {
    const f = makeFakeDb(seed());

    await deliverAndApprove(f, 1000, 0.00533);

    const inv = f.tables.inventory_items[0];
    expect(Number(inv.stock_base_qty)).toBe(1000);
    expect(Number(inv.stock_value_fils)).toBe(5330);

    // value / qty is the rate the owner typed, in BHD per piece.
    const avgFilsPerPc =
      Number(inv.stock_value_fils) / Number(inv.stock_base_qty);
    expect(avgFilsPerPc / 1000).toBeCloseTo(0.00533, 8);
  });

  it("still keeps every money TOTAL a whole number of fils", async () => {
    const f = makeFakeDb(seed());

    // 3 pc at 5.33 fils = 15.99 fils, which must land on a whole fil.
    await deliverAndApprove(f, 3, 0.00533);

    const line = f.tables.purchase_items[0];
    expect(Number(line.line_total_fils)).toBe(16);
    expect(Number.isInteger(Number(line.line_total_fils))).toBe(true);
    expect(Number.isInteger(Number(f.tables.purchases[0].total_fils))).toBe(
      true,
    );
    expect(
      Number.isInteger(Number(f.tables.inventory_items[0].stock_value_fils)),
    ).toBe(true);
  });

  it("leaves an ordinary whole-fil cost untouched", async () => {
    const f = makeFakeDb(seed());

    await deliverAndApprove(f, 4, 2.5);

    const line = f.tables.purchase_items[0];
    expect(Number(line.unit_cost_fils)).toBe(2500);
    expect(Number(line.line_total_fils)).toBe(10000); // 10.000 BHD
  });
});

describe("the approval validator", () => {
  it("accepts a fractional unit cost", () => {
    const parsed = purchaseApproveSchema.safeParse({
      items: [
        {
          purchaseItemId: "11111111-1111-4111-8111-111111111111",
          unitCostFils: 5.33,
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("still rejects a negative one", () => {
    const parsed = purchaseApproveSchema.safeParse({
      items: [
        {
          purchaseItemId: "11111111-1111-4111-8111-111111111111",
          unitCostFils: -1,
        },
      ],
    });

    expect(parsed.success).toBe(false);
  });
});
