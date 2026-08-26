-- ============================================================================
-- purchase_items.unit_cost_fils — widen bigint -> numeric for sub-fil rates
--
-- The same bug 20260709_inventory_default_cost_precision.sql fixed for
-- inventory_items.default_cost_fils, in the other half of the costing path.
--
-- unit_cost_fils is the cost of ONE purchase unit — a rate, not a money amount.
-- For anything cheap that rate is a fraction of a fil: lids at 0.00533 BHD/pc =
-- 5.33 fils/pc, milk at 0.00054 BHD/ml = 0.54 fils/ml. A bigint rounded 5.33 to
-- 5, so 1000 lids costed out at 5.000 BHD instead of 5.330 — and cheaper items
-- rounded to 0 or doubled to 1.
--
-- This does NOT loosen the project's money rule: money AMOUNTS (line_total_fils,
-- total_fils, stock_value_fils, COGS) remain integer fils. Only this unit rate
-- is fractional, and purchases.ts already rounds every line total with
-- Math.round(purchaseQty * unitCostFils), so the totals stay whole fils.
-- ============================================================================

alter table purchase_items
  alter column unit_cost_fils type numeric using unit_cost_fils::numeric;

-- The >= 0 check and the not-null constraint carry over unchanged.
