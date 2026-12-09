-- ============================================================================
-- Historical count correction — preview, READ ONLY
--
-- What re-running the six approved inventory counts under the corrected rule
-- would book, per count and per item. Writes nothing: it is SELECTs only, and
-- is safe to run against production on the read-only role.
--
-- The owner's before/after report is kept outside the repository; the
-- mechanism and preconditions are in docs/audit/INVENTORY-COUNT-ACCURACY.md.
--
-- The arithmetic is the closed form in src/lib/calculations/count-chain.ts,
-- whose tests prove it agrees with the services themselves (counts actually run
-- through reviewCount, with deliveries in between). Re-running six counts is a
-- chain — each count is measured against a position an earlier correction is
-- part of — but the chain telescopes:
--
--   expected_j = S_j + V_(j-1),  v_j = c_j - expected_j,  V_j = c_j - S_j
--
-- so each count needs only its own counted figure and the non-count movements
-- up to its own date. That is what `lag()` supplies below.
--
-- Two details that are the whole point of the fix:
--
--   1. A receipt is dated by `purchases.purchased_on`, not by the ledger row's
--      `occurred_on` — approval used to stamp the approval day, so most purchase
--      ledger rows carry a date later than the day the goods arrived.
--   2. Purchases and waste still awaiting approval are part of the expected
--      position. The goods are on the shelf (or already gone) and were counted
--      that way; leaving them out is what made approval order change the books.
--
-- "Old" figures come from `inventory_cost_history`, i.e. what was ACTUALLY
-- applied — deliberately not `inventory_count_items.variance_base_qty`, which
-- is the submission-time snapshot the owner reviewed. For three of the six
-- counts those two numbers differ, which is the bug in plain sight.
-- ============================================================================

with counts as (
  select id, effective_on
  from inventory_counts
  where status = 'approved'
),
moves as (
  -- Landed non-count movements, dated by when the goods moved.
  select h.inventory_item_id,
         case when h.source_type in ('purchase', 'purchase_reverse')
              then coalesce(p.purchased_on, h.occurred_on)
              else h.occurred_on
         end as eff_on,
         h.qty_delta
  from inventory_cost_history h
  left join purchases p on p.id = h.source_id
  where h.source_type <> 'count'

  union all

  -- Receipts recorded but not yet approved: on the shelf, not in the ledger.
  select pi.inventory_item_id, p.purchased_on, pi.base_qty
  from purchase_items pi
  join purchases p on p.id = pi.purchase_id
  where p.status = 'needs_review'

  union all

  -- Waste recorded but not yet approved: off the shelf, not in the ledger.
  select w.inventory_item_id,
         coalesce(w.effective_on, w.occurred_at::date),
         -w.base_qty
  from waste_logs w
  where w.status = 'needs_review'
),
lines as (
  select c.id                      as count_id,
         c.effective_on,
         i.inventory_item_id,
         i.counted_base_qty,
         i.variance_base_qty       as reviewed_variance,
         coalesce((select sum(h.qty_delta) from inventory_cost_history h
                    where h.source_type = 'count' and h.source_id = c.id
                      and h.inventory_item_id = i.inventory_item_id), 0) as old_qty,
         coalesce((select sum(h.value_delta) from inventory_cost_history h
                    where h.source_type = 'count' and h.source_id = c.id
                      and h.inventory_item_id = i.inventory_item_id), 0) as old_val,
         coalesce((select sum(m.qty_delta) from moves m
                    where m.inventory_item_id = i.inventory_item_id
                      and m.eff_on <= c.effective_on), 0)                as s_j
  from counts c
  join inventory_count_items i on i.count_id = c.id
  where i.excluded_at is null
),
chained as (
  select l.*,
         coalesce(lag(l.counted_base_qty - l.s_j) over (
           partition by l.inventory_item_id order by l.effective_on), 0) as cum_prev
  from lines l
),
priced as (
  select ch.*,
         ch.s_j + ch.cum_prev                           as new_expected,
         ch.counted_base_qty - (ch.s_j + ch.cum_prev)   as new_qty,
         -- fallbackUnitCostFils: live average, then last paid, then default.
         round(case when it.stock_base_qty > 0 and it.stock_value_fils > 0
                      then it.stock_value_fils::numeric / it.stock_base_qty
                    when it.last_unit_cost_fils > 0
                      then it.last_unit_cost_fils::numeric
                    else it.default_cost_fils::numeric end
               * (ch.counted_base_qty - (ch.s_j + ch.cum_prev)))         as new_val,
         it.name, it.stock_unit, it.base_per_stock, it.stock_base_qty
  from chained ch
  join inventory_items it on it.id = ch.inventory_item_id
)

-- ---------------------------------------------------------------- per count --
select effective_on,
       count(*)                                              as lines,
       round(sum(old_qty)::numeric, 1)                       as old_qty_base,
       round(sum(new_qty)::numeric, 1)                       as new_qty_base,
       round(sum(reviewed_variance)::numeric, 1)             as reviewed_qty_base,
       sum(old_val)                                          as old_val_fils,
       sum(new_val)                                          as new_val_fils,
       sum(new_val) - sum(old_val)                           as pl_swing_fils
from priced
group by effective_on
order by effective_on;

-- ----------------------------------------------------------------- per item --
-- Re-run the CTEs above and swap this in for the final SELECT.
--
-- select name, stock_unit,
--        round((stock_base_qty / base_per_stock)::numeric, 2)                        as now_stock,
--        round(((sum(new_qty) - sum(old_qty)) / base_per_stock)::numeric, 2)         as change_stock,
--        round(((stock_base_qty + sum(new_qty) - sum(old_qty))
--               / base_per_stock)::numeric, 2)                                       as after_stock,
--        sum(new_val) - sum(old_val)                                                 as val_change_fils
-- from priced
-- group by name, stock_unit, base_per_stock, stock_base_qty
-- having abs((sum(new_qty) - sum(old_qty)) / base_per_stock) >= 1
-- order by abs((sum(new_qty) - sum(old_qty)) / base_per_stock) desc;
