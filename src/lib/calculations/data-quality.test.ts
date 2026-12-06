import { describe, it, expect } from "vitest";
import {
  inventoryDataQualityOf,
  nearDuplicateCategories,
  zeroCostRecipeItems,
  type DataQualityItem,
} from "./data-quality";

let n = 0;
const item = (
  category: string | null,
  over: Partial<DataQualityItem> = {},
): DataQualityItem => ({
  id: `i${++n}`,
  name: `Item ${n}`,
  category,
  defaultCostFils: 1000,
  lastUnitCostFils: 1000,
  ...over,
});

/**
 * The category spellings actually in the live database, with their item counts.
 * Used as one fixture so the detector is judged on real data and not on cases
 * chosen to suit it: it must find the three known pairs and invent nothing.
 */
const LIVE_CATEGORIES: [string, number][] = [
  ["Coffee", 5],
  ["Dairy", 6],
  ["Drink", 3],
  ["Inventory", 10],
  ["Packaging", 4],
  ["Packiging", 18],
  ["Powders", 3],
  ["Sweets", 2],
  ["syrup", 9],
  ["Syrup", 3],
  ["Tea", 1],
  ["Utensils", 1],
  ["utinsels", 1],
  ["Water", 1],
];

function liveItems(): DataQualityItem[] {
  return LIVE_CATEGORIES.flatMap(([category, count]) =>
    Array.from({ length: count }, () => item(category)),
  );
}

describe("nearDuplicateCategories", () => {
  it("finds exactly the three clashes in the live category list", () => {
    const items = liveItems();
    const clashes = nearDuplicateCategories(items, new Set());
    const groups = clashes.map((c) =>
      c.variants.map((v) => v.category).sort(),
    );
    expect(groups).toHaveLength(3);
    expect(groups).toContainEqual(["Packaging", "Packiging"]);
    expect(groups).toContainEqual(["Syrup", "syrup"]);
    expect(groups).toContainEqual(["Utensils", "utinsels"]);
  });

  it("invents no clash among the categories that are spelt one way", () => {
    const clashes = nearDuplicateCategories(liveItems(), new Set());
    const clashed = new Set(
      clashes.flatMap((c) => c.variants.map((v) => v.category)),
    );
    for (const safe of [
      "Coffee",
      "Dairy",
      "Drink",
      "Inventory",
      "Powders",
      "Sweets",
      "Tea",
      "Water",
    ]) {
      expect(clashed.has(safe)).toBe(false);
    }
  });

  it("reports the items split across a clash, biggest split first", () => {
    const clashes = nearDuplicateCategories(liveItems(), new Set());
    expect(clashes[0].itemCount).toBe(22); // Packaging 4 + Packiging 18
    expect(clashes[0].variants[0].category).toBe("Packiging"); // commonest
    expect(clashes.map((c) => c.itemCount)).toEqual([22, 12, 2]);
  });

  it("catches a difference of case alone", () => {
    const clashes = nearDuplicateCategories(
      [item("Syrup"), item("syrup")],
      new Set(),
    );
    expect(clashes).toHaveLength(1);
  });

  it("does not merge two short words that differ by a letter", () => {
    // "Tea" and "Sea" are different categories; one edit in three letters is
    // not a typo signal. Tolerance is 0 below five characters.
    expect(nearDuplicateCategories([item("Tea"), item("Sea")], new Set()))
      .toEqual([]);
  });

  it("does not merge two long words that merely share a shape", () => {
    expect(
      nearDuplicateCategories([item("Packaging"), item("Beverages")], new Set()),
    ).toEqual([]);
  });

  it("counts how many of each spelling's items are in a recipe", () => {
    const a = item("Packaging");
    const b = item("Packiging");
    const c = item("Packiging");
    const clashes = nearDuplicateCategories([a, b, c], new Set([a.id, b.id]));
    const byName = new Map(clashes[0].variants.map((v) => [v.category, v]));
    expect(byName.get("Packaging")!.inRecipeCount).toBe(1);
    expect(byName.get("Packiging")!.inRecipeCount).toBe(1);
    expect(byName.get("Packiging")!.itemCount).toBe(2);
  });

  it("ignores items with no category rather than grouping them together", () => {
    expect(
      nearDuplicateCategories([item(null), item(null), item("  ")], new Set()),
    ).toEqual([]);
  });
});

describe("zeroCostRecipeItems", () => {
  it("reports an item at zero cost that a recipe depends on", () => {
    const lid = item("Packiging", { defaultCostFils: 0, lastUnitCostFils: 0 });
    const found = zeroCostRecipeItems([lid], new Map([[lid.id, 3]]));
    expect(found).toEqual([
      { id: lid.id, name: lid.name, category: "Packiging", recipeCount: 3 },
    ]);
  });

  it("ignores a zero-cost item no recipe uses", () => {
    const spare = item("Inventory", {
      defaultCostFils: 0,
      lastUnitCostFils: 0,
    });
    expect(zeroCostRecipeItems([spare], new Map())).toEqual([]);
  });

  it("does not flag an item that has either cost", () => {
    // `effectiveUnitCostFils` falls back to last_unit_cost_fils, so one of the
    // two being set means the recipe is costed.
    const a = item("Dairy", { defaultCostFils: 0, lastUnitCostFils: 500 });
    const b = item("Dairy", { defaultCostFils: 500, lastUnitCostFils: 0 });
    const counts = new Map([
      [a.id, 1],
      [b.id, 1],
    ]);
    expect(zeroCostRecipeItems([a, b], counts)).toEqual([]);
  });

  it("ranks by how many recipes are affected", () => {
    const few = item("Packiging", {
      defaultCostFils: 0,
      lastUnitCostFils: 0,
      name: "16oz lids",
    });
    const many = item("Packiging", {
      defaultCostFils: 0,
      lastUnitCostFils: 0,
      name: "12oz Lids",
    });
    const found = zeroCostRecipeItems(
      [few, many],
      new Map([
        [few.id, 2],
        [many.id, 9],
      ]),
    );
    expect(found.map((f) => f.name)).toEqual(["12oz Lids", "16oz lids"]);
  });
});

describe("inventoryDataQualityOf", () => {
  it("reports the live shape: three clashes, five zero-cost, one uncategorised", () => {
    const items = liveItems();
    // Five Packiging items at zero cost, all in recipes — the audited figure.
    const zeroes = items.filter((i) => i.category === "Packiging").slice(0, 5);
    for (const z of zeroes) {
      z.defaultCostFils = 0;
      z.lastUnitCostFils = 0;
    }
    const uncategorised = item(null);
    items.push(uncategorised);

    const recipeCounts = new Map<string, number>([
      ...zeroes.map((z) => [z.id, 2] as [string, number]),
      [uncategorised.id, 1],
    ]);

    const q = inventoryDataQualityOf(items, recipeCounts);
    expect(q.categoryClashes).toHaveLength(3);
    expect(q.zeroCostInRecipes).toHaveLength(5);
    expect(q.uncategorised).toHaveLength(1);
    expect(q.clean).toBe(false);
  });

  it("is clean when nothing is wrong", () => {
    const q = inventoryDataQualityOf(
      [item("Coffee"), item("Dairy")],
      new Map(),
    );
    expect(q).toMatchObject({
      categoryClashes: [],
      zeroCostInRecipes: [],
      uncategorised: [],
      clean: true,
    });
  });

  it("is clean on an empty inventory", () => {
    expect(inventoryDataQualityOf([], new Map()).clean).toBe(true);
  });
});
