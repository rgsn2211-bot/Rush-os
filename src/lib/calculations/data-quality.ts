/**
 * Inventory data-quality checks: the two faults that make costs wrong without
 * making anything look broken.
 *
 * **1. Near-duplicate categories.** `inventory_items.category` is free text, so
 * one real category can exist under several spellings and every per-category
 * figure silently splits between them. On the audited data:
 *
 * | Spelling | Items | In recipes | At zero cost |
 * |---|---:|---:|---:|
 * | `Packaging` | 4 | 4 | 0 |
 * | `Packiging` | 18 | 17 | 5 |
 * | `syrup` | 9 | 9 | 0 |
 * | `Syrup` | 3 | 3 | 0 |
 * | `Utensils` | 1 | 1 | 0 |
 * | `utinsels` | 1 | 1 | 0 |
 *
 * This is also the correction to a finding in the audit itself, which reported
 * "only 4 packaging items appear in any recipe across 151 products" and read it
 * as 230–350 BHD/period of packaging cost missing from recipes. It was reading
 * one spelling. Twenty-one of the twenty-two packaging items ARE in recipes;
 * the real fault is five of them costing zero. No per-order packaging add-on is
 * wanted — requirement 7 forbids a second deduction path, and recipes already
 * carry the cost correctly for the items that have one.
 *
 * **2. Zero-cost items used in recipes.** An item with no cost at all
 * contributes nothing to any recipe that uses it, so every product containing
 * it is costed too low and its margin reads too high. Five items are in this
 * state, all in `Packiging`, all in recipes: lids and bottles received at zero
 * value.
 *
 * Both are **reported, never corrected automatically.** Merging categories or
 * guessing a cost is a decision about the shop's data, and a wrong guess
 * propagates into COGS and margin everywhere.
 */

export interface CategoryClash {
  /** The spellings that look like one category, commonest first. */
  variants: { category: string; itemCount: number; inRecipeCount: number }[];
  /** Items across every spelling. */
  itemCount: number;
}

export interface ZeroCostItem {
  id: string;
  name: string;
  category: string | null;
  /** How many recipes use it — every one of them is costed too low. */
  recipeCount: number;
}

export interface InventoryDataQuality {
  categoryClashes: CategoryClash[];
  zeroCostInRecipes: ZeroCostItem[];
  /** Items with no category at all; they fall out of every category total. */
  uncategorised: { id: string; name: string }[];
  /** True when nothing needs the owner's attention. */
  clean: boolean;
}

export interface DataQualityItem {
  id: string;
  name: string;
  category: string | null;
  defaultCostFils: number;
  lastUnitCostFils: number;
}

/**
 * Levenshtein distance, iterative with two rows.
 *
 * Needed because the real pairs are not case variants alone: `Packaging` /
 * `Packiging` differ by one letter and `Utensils` / `utinsels` by two once
 * lowercased. Comparing lowercased strings for equality would catch
 * `syrup`/`Syrup` and miss both of the others.
 */
function distance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        prev[j] + 1, // deletion
        row[j - 1] + 1, // insertion
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), // substitution
      );
    }
    prev = row;
  }
  return prev[b.length];
}

/**
 * How far apart two category names may be and still be called the same one.
 *
 * Scaled by length, because one edit in a short word is usually a different
 * word ("Tea" / "Sea") while one edit in a long one is usually a typo
 * ("Packaging" / "Packiging"). Case is already removed before this applies, so
 * a tolerance of 0 still catches `syrup` / `Syrup`.
 */
function toleranceFor(length: number): number {
  if (length < 5) return 0;
  if (length < 8) return 1;
  return 2;
}

/**
 * Group category spellings that look like the same category. Only groups with
 * more than one spelling are returned — a category spelt one way is fine.
 */
export function nearDuplicateCategories(
  items: DataQualityItem[],
  recipeItemIds: ReadonlySet<string>,
): CategoryClash[] {
  const counts = new Map<
    string,
    { category: string; itemCount: number; inRecipeCount: number }
  >();
  for (const item of items) {
    if (item.category === null || item.category.trim() === "") continue;
    const entry = counts.get(item.category) ?? {
      category: item.category,
      itemCount: 0,
      inRecipeCount: 0,
    };
    entry.itemCount += 1;
    if (recipeItemIds.has(item.id)) entry.inRecipeCount += 1;
    counts.set(item.category, entry);
  }

  // Greedy single-link grouping: walk the spellings commonest first and attach
  // each one to the first group it is close enough to. With a handful of
  // categories this is exact enough.
  //
  // Commonest first is presentation only, NOT a recommendation of which
  // spelling to keep: on the live data the misspelling `Packiging` has 18 items
  // against `Packaging`'s 4. Which is correct is the owner's call.
  const ordered = [...counts.values()].sort(
    (a, b) =>
      b.itemCount - a.itemCount || a.category.localeCompare(b.category),
  );
  const groups: (typeof ordered)[] = [];
  for (const entry of ordered) {
    const key = entry.category.trim().toLowerCase();
    const group = groups.find((g) =>
      g.some((member) => {
        const other = member.category.trim().toLowerCase();
        return (
          distance(key, other) <=
          toleranceFor(Math.min(key.length, other.length))
        );
      }),
    );
    if (group) group.push(entry);
    else groups.push([entry]);
  }

  return groups
    .filter((g) => g.length > 1)
    .map((variants) => ({
      variants,
      itemCount: variants.reduce((s, v) => s + v.itemCount, 0),
    }))
    .sort((a, b) => b.itemCount - a.itemCount);
}

/** Items at zero cost that a recipe depends on, worst offenders first. */
export function zeroCostRecipeItems(
  items: DataQualityItem[],
  recipeCountByItem: ReadonlyMap<string, number>,
): ZeroCostItem[] {
  return items
    .filter(
      (i) =>
        i.defaultCostFils === 0 &&
        i.lastUnitCostFils === 0 &&
        (recipeCountByItem.get(i.id) ?? 0) > 0,
    )
    .map((i) => ({
      id: i.id,
      name: i.name,
      category: i.category,
      recipeCount: recipeCountByItem.get(i.id) ?? 0,
    }))
    .sort((a, b) => b.recipeCount - a.recipeCount || a.name.localeCompare(b.name));
}

export function inventoryDataQualityOf(
  items: DataQualityItem[],
  recipeCountByItem: ReadonlyMap<string, number>,
): InventoryDataQuality {
  const recipeItemIds = new Set(recipeCountByItem.keys());
  const categoryClashes = nearDuplicateCategories(items, recipeItemIds);
  const zeroCostInRecipes = zeroCostRecipeItems(items, recipeCountByItem);
  const uncategorised = items
    .filter((i) => i.category === null || i.category.trim() === "")
    .map((i) => ({ id: i.id, name: i.name }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    categoryClashes,
    zeroCostInRecipes,
    uncategorised,
    clean:
      categoryClashes.length === 0 &&
      zeroCostInRecipes.length === 0 &&
      uncategorised.length === 0,
  };
}
