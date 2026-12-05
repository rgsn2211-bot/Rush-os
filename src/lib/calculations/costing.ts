/**
 * Inventory costing — weighted-average confirmed cost.
 *
 * Design choice: we never store a rounded "average cost". Instead each item
 * carries two numbers:
 *   - stockBaseQty   : how much is on hand, in the item's base unit
 *   - stockValueFils : the total value of that stock, in integer fils
 *
 * The weighted-average unit cost is simply stockValueFils / stockBaseQty,
 * computed only when displayed. This keeps money math exact (integer fils add
 * up perfectly) and avoids rounding drift across many receipts and sales.
 *
 * All money is integer fils (BHD x 1000). All quantities are in base units.
 */

export interface StockState {
  /** Quantity on hand, in base units. */
  baseQty: number;
  /** Total value of stock on hand, in fils. */
  valueFils: number;
}

/**
 * Convert a quantity expressed in purchase units into base units.
 *
 * Two conversion factors are involved because items are bought, stored, and
 * costed in three different units:
 *   - unitsPerPurchase : stock units per purchase unit (e.g. 25 kg per bag)
 *   - basePerStock     : base units per stock unit     (e.g. 1000 g per kg)
 *
 * Example: 2 bags, 25 kg/bag, 1000 g/kg -> 2 * 25 * 1000 = 50 000 g.
 * basePerStock defaults to 1 for items whose stock and base units are the same.
 * Both factors must be > 0.
 */
export function purchaseToBaseQty(
  purchaseQty: number,
  unitsPerPurchase: number,
  basePerStock = 1,
): number {
  if (unitsPerPurchase <= 0) {
    throw new Error("unitsPerPurchase must be greater than 0");
  }
  if (basePerStock <= 0) {
    throw new Error("basePerStock must be greater than 0");
  }
  return purchaseQty * unitsPerPurchase * basePerStock;
}

/**
 * Stock units -> base units. What a worker counts on the shelf (e.g. 3 bags)
 * expressed in the unit inventory is tracked in (e.g. 300 pieces).
 *
 * Used both to store count/waste submissions and to show the worker a live
 * "3 bags = 300 pc" hint so a quantity entered in the wrong unit is obvious
 * before it is submitted.
 */
export function stockToBaseQty(stockQty: number, basePerStock = 1): number {
  if (basePerStock <= 0) {
    throw new Error("basePerStock must be greater than 0");
  }
  return stockQty * basePerStock;
}

/**
 * Receive stock into an item. Adds quantity and its value; the new weighted
 * average falls out automatically. Returns the updated stock state.
 *
 * @param current        current stock state
 * @param receivedBaseQty quantity received, in base units (must be > 0)
 * @param receivedValueFils total value of the received quantity, in fils (>= 0)
 */
export function receiveStock(
  current: StockState,
  receivedBaseQty: number,
  receivedValueFils: number,
): StockState {
  if (receivedBaseQty <= 0) {
    throw new Error("receivedBaseQty must be greater than 0");
  }
  if (receivedValueFils < 0) {
    throw new Error("receivedValueFils cannot be negative");
  }
  return {
    baseQty: current.baseQty + receivedBaseQty,
    valueFils: current.valueFils + receivedValueFils,
  };
}

/**
 * Un-receive stock: the exact inverse of `receiveStock`.
 *
 * Takes back the quantity a receipt brought in and the value it brought with
 * it, so voiding or re-entering a purchase that nothing has touched since
 * restores the item precisely.
 *
 * **It does not clamp at zero, and that is the point.** Both call sites used to
 * do `Math.max(0, qty - received)` and `Math.max(0, value - receivedValue)`,
 * which invents inventory whenever the goods have since been sold: receive 100
 * units for 5.000 BHD, sell all 100 (stock 0, value 0), then void the purchase —
 * the clamp leaves 0 units worth 0 instead of −100 worth −5.000, so 5.000 BHD of
 * cost silently disappears from the books and the item's average is wrong from
 * then on. It also breaks the invariant `value = avg x qty` that
 * `consumeStockAllowNegative` maintains deliberately into negative territory.
 *
 * Negative stock is already a supported, visible state: POS deductions and waste
 * produce it and it raises an alert. A reversal has no reason to be the one
 * operation that hides it.
 */
export function reverseReceipt(
  current: StockState,
  receivedBaseQty: number,
  receivedValueFils: number,
): StockState {
  if (receivedBaseQty <= 0) {
    throw new Error("receivedBaseQty must be greater than 0");
  }
  if (receivedValueFils < 0) {
    throw new Error("receivedValueFils cannot be negative");
  }
  return {
    baseQty: current.baseQty - receivedBaseQty,
    valueFils: current.valueFils - receivedValueFils,
  };
}

/**
 * The current weighted-average unit cost in fils, or 0 when there is no stock.
 * This is a derived display value and may be fractional — do not store it.
 */
export function averageUnitCostFils(state: StockState): number {
  if (state.baseQty <= 0) return 0;
  return state.valueFils / state.baseQty;
}

/**
 * Consume stock (a sale via recipe, waste, etc.). Removes quantity at the
 * current weighted-average cost and returns both the new stock state and the
 * value removed (this value is the COGS for the consumption).
 *
 * Removing the last of the stock zeroes the value exactly (no rounding crumbs).
 */
export function consumeStock(
  current: StockState,
  consumedBaseQty: number,
): { state: StockState; cogsFils: number } {
  if (consumedBaseQty <= 0) {
    throw new Error("consumedBaseQty must be greater than 0");
  }
  if (consumedBaseQty > current.baseQty) {
    throw new Error("cannot consume more than the quantity on hand");
  }

  const remainingQty = current.baseQty - consumedBaseQty;

  // If we're emptying the item, remove all remaining value to avoid leftover fils.
  const cogsFils =
    remainingQty === 0
      ? current.valueFils
      : Math.round(averageUnitCostFils(current) * consumedBaseQty);

  return {
    state: {
      baseQty: remainingQty,
      valueFils: current.valueFils - cogsFils,
    },
    cogsFils,
  };
}

/**
 * Consume stock allowing the quantity to go below zero.
 *
 * Used for consumptions that already happened in the real world (POS sales,
 * waste) where the system's on-hand number may simply be behind — e.g. a
 * purchase was not entered yet. Refusing or clamping the deduction would
 * understate COGS, so instead the stock goes negative and the shortfall is
 * costed at a fallback unit cost.
 *
 * How the shortfall is valued:
 *   - The on-hand portion (if any) consumes ALL remaining value exactly, so no
 *     rounding crumbs are left behind (same rule as consumeStock).
 *   - The portion beyond on-hand is costed at `fallbackUnitCostFils` per base
 *     unit (typically the item's last known average cost, or its default cost),
 *     rounded once for the whole shortfall.
 *
 * The resulting state keeps the invariant value = avg x qty into negative
 * territory: qty goes negative and value carries the matching negative amount.
 * A later receiveStock simply adds qty and value, so the average self-corrects.
 *
 * Example: 10 on hand worth 500 fils, consume 25 with fallback 60 fils/unit:
 *   cogs = 500 + round(15 * 60) = 1400; new state = { -15, -900 }.
 *   Receiving 20 @ 60 later gives { 5, 300 } — a clean 60 fils average again.
 */
export function consumeStockAllowNegative(
  current: StockState,
  consumedBaseQty: number,
  fallbackUnitCostFils: number,
): { state: StockState; cogsFils: number } {
  if (consumedBaseQty <= 0) {
    throw new Error("consumedBaseQty must be greater than 0");
  }
  if (fallbackUnitCostFils < 0) {
    throw new Error("fallbackUnitCostFils cannot be negative");
  }

  // Fits within on-hand stock: behave exactly like consumeStock.
  if (consumedBaseQty <= current.baseQty) {
    return consumeStock(current, consumedBaseQty);
  }

  const onHandQty = Math.max(0, current.baseQty);
  const onHandValueFils = onHandQty > 0 ? current.valueFils : 0;
  const shortfallQty = consumedBaseQty - onHandQty;
  const shortfallCostFils = Math.round(shortfallQty * fallbackUnitCostFils);

  return {
    state: {
      baseQty: current.baseQty - consumedBaseQty,
      valueFils: current.valueFils - onHandValueFils - shortfallCostFils,
    },
    cogsFils: onHandValueFils + shortfallCostFils,
  };
}

/**
 * Reconcile stock to a physically counted quantity (inventory count approval).
 *
 * The physical count is the source of truth, so on-hand is SET to the counted
 * quantity (not adjusted by a delta) and revalued at the current weighted-average
 * unit cost. When there is no stock to derive a cost from (baseQty === 0), the
 * item's default cost is used instead.
 *
 * Returns the new stock state and the value change: positive for an overage
 * (stock gained value), negative for a shortage (shrinkage loss). Counting to
 * zero writes off all remaining value exactly.
 */
export function reconcileCount(
  current: StockState,
  countedBaseQty: number,
  defaultCostFils: number,
): { state: StockState; varianceFils: number } {
  if (countedBaseQty < 0) {
    throw new Error("countedBaseQty cannot be negative");
  }
  const unitCostFils =
    current.baseQty > 0 ? averageUnitCostFils(current) : defaultCostFils;
  const newValueFils = Math.round(unitCostFils * countedBaseQty);
  return {
    state: { baseQty: countedBaseQty, valueFils: newValueFils },
    varianceFils: newValueFils - current.valueFils,
  };
}

export type CostingMethod = "weighted_average" | "fixed";

/**
 * The unit cost to use for an item, respecting its costing method.
 * - fixed: always uses defaultCostFils
 * - weighted_average: uses the live average, falling back to defaultCostFils
 *   when there is no stock on hand
 */
export function effectiveUnitCostFils(
  state: StockState,
  costingMethod: CostingMethod,
  defaultCostFils: number,
): number {
  if (costingMethod === "fixed") return defaultCostFils;
  const avg = averageUnitCostFils(state);
  return avg > 0 ? avg : defaultCostFils;
}

export interface RecipeIngredientCost {
  /** Quantity the recipe uses, in the ingredient's base unit. */
  qtyBase: number;
  /** The ingredient's current weighted-average unit cost, in fils. */
  unitCostFils: number;
}

/**
 * Total recipe cost of a product, in fils — the sum of each ingredient's
 * (quantity x weighted-average unit cost), rounded to whole fils per line.
 */
export function recipeCostFils(ingredients: RecipeIngredientCost[]): number {
  return ingredients.reduce(
    (total, ing) => total + Math.round(ing.qtyBase * ing.unitCostFils),
    0,
  );
}

/**
 * Gross margin of a product in fils (selling price minus recipe cost) and as a
 * percentage of the selling price. Margin% is 0 when the price is 0.
 */
export function grossMargin(
  priceFils: number,
  costFils: number,
): { marginFils: number; marginPct: number } {
  const marginFils = priceFils - costFils;
  const marginPct = priceFils > 0 ? (marginFils / priceFils) * 100 : 0;
  return { marginFils, marginPct };
}
