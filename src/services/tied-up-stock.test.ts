import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb } from "@/test-stubs/fake-supabase";
import { getInventoryInsights } from "@/services/inventory-insights";
import { todayInBahrain, addDays } from "@/lib/dates";

const TODAY = todayInBahrain();

const item = (
  id: string,
  name: string,
  stockBaseQty: number,
  stockValueFils: number,
  over: Record<string, unknown> = {},
) => ({
  id,
  name,
  category: "Packaging",
  base_unit: "pc",
  stock_unit: "pc",
  base_per_stock: 1,
  purchase_unit: "box",
  units_per_purchase: 100,
  expiry: false,
  tracks_open: false,
  shelf_life_days: null,
  open_life_days: null,
  min_base_qty: 0,
  max_base_qty: null,
  safety_days: 0,
  supplier_id: null,
  stock_base_qty: stockBaseQty,
  stock_value_fils: stockValueFils,
  last_unit_cost_fils: 10,
  default_cost_fils: 10,
  costing_method: "weighted_average",
  status: "approved",
  created_by: null,
  created_at: `${TODAY}T00:00:00Z`,
  updated_at: `${TODAY}T00:00:00Z`,
  ...over,
});

/** `n` days of consumption spread one row per day, ending yesterday. */
const usageRows = (itemId: string, perDay: number, days: number) =>
  Array.from({ length: days }, (_, i) => ({
    id: `${itemId}-u${i}`,
    occurred_on: addDays(TODAY, -(i + 1)),
    source_type: "pos_import",
    source_id: `imp-${i}`,
    inventory_item_id: itemId,
    qty_base: perDay,
    cogs_fils: perDay * 10,
  }));

const empty = {
  suppliers: [],
  products: [],
  recipe_ingredients: [],
  inventory_usage: [],
};

describe("getInventoryInsights — money on the shelf", () => {
  it("separates stock that is slow from stock that is not moving at all", async () => {
    const db = makeFakeDb({
      ...empty,
      inventory_items: [
        // 3,000 units at 10/day is 300 days of cover: 210 days past target.
        item("slow", "16oz ColdCups", 3000, 30000),
        // Nothing consumed, and worth more than the floor.
        item("idle", "summer box", 8, 24000),
        // 300 units at 10/day is 30 days: healthy.
        item("fine", "12oz HotCup", 300, 3000),
        // Not moving, but worth 1.860 BHD — below the floor, so no line.
        item("cheap", "Dettol Floor Cleaner", 1, 1860),
      ],
      inventory_usage: [
        ...usageRows("slow", 10, 29),
        ...usageRows("fine", 10, 29),
      ],
      products: [{ id: "p1", status: "approved" }],
      recipe_ingredients: [
        { id: "r1", inventory_item_id: "slow", product_id: "p1" },
      ],
    });

    const insights = await getInventoryInsights(
      db as unknown as SupabaseClient,
    );
    const { overstocked, notMoving, tiedUpFils, excessFils } = insights.tiedUp;

    expect(overstocked.map((l) => l.item.item.name)).toEqual(["16oz ColdCups"]);
    expect(notMoving.map((l) => l.item.item.name)).toEqual(["summer box"]);

    // 290 of 29 days is 9.67/day; 90 days keeps 870 units of 3,000.
    const slow = overstocked[0];
    expect(Math.round(slow.coverDays!)).toBe(310);
    expect(slow.excessValueFils).toBe(21300);
    // Reported, never interpreted: the owner sees which items a recipe uses.
    expect(slow.recipeCount).toBe(1);
    expect(notMoving[0].recipeCount).toBe(0);

    expect(tiedUpFils).toBe(30000 + 24000);
    expect(excessFils).toBe(21300 + 24000);
  });

  it("raises the target for a slow supplier instead of flagging the item", async () => {
    const db = makeFakeDb({
      ...empty,
      suppliers: [
        { id: "s1", name: "Far away", lead_time_days: 60, status: "approved" },
      ],
      inventory_items: [
        item("imported", "Beans", 1000, 60000, {
          supplier_id: "s1",
          safety_days: 14,
        }),
      ],
      // 10/day over 29 days: ~290 units, roughly 103 days of cover.
      inventory_usage: usageRows("imported", 10, 29),
    });

    const insights = await getInventoryInsights(
      db as unknown as SupabaseClient,
    );
    // 60 + 14 + 30 = 104 days of target, so 103 days of stock is prudent.
    expect(insights.tiedUp.overstocked).toHaveLength(0);
    expect(insights.tiedUp.excessFils).toBe(0);
  });

  it("says nothing at all when every item is inside its target", async () => {
    const db = makeFakeDb({
      ...empty,
      inventory_items: [item("fine", "12oz HotCup", 300, 3000)],
      inventory_usage: usageRows("fine", 10, 29),
    });
    const insights = await getInventoryInsights(
      db as unknown as SupabaseClient,
    );
    expect(insights.tiedUp.tiedUpFils).toBe(0);
    expect(insights.tiedUp.notMoving).toHaveLength(0);
  });
});
