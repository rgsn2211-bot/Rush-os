-- ============================================================================
-- Rush OS — the figures, recomputed independently after the migrations
--
-- Read-only. Run against a migrated copy of production before the live window,
-- and against production after it; the two must agree.
--
-- These are recomputed from the tables in SQL rather than read out of the
-- application, so that agreeing with the app means something. The audited
-- benchmark (snapshot 2026-12-04) was a net loss of 749,464 fils for
-- 1 Aug - 3 Dec 2026, against +638,472 displayed by the capped read.
--
-- The benchmark is a yardstick, not a target. The shop keeps trading, so rows
-- are added legitimately; where a figure has moved, the reconciliation has to
-- account for the difference, not the figure be forced to match.
--
--   psql "$URL" -v from="'2026-08-01'" -v to="'2026-12-03'" \
--     -f supabase/post-migration-figures.sql
-- ============================================================================

\set ON_ERROR_STOP on
\if :{?from} \else \set from '\'2026-08-01\'' \endif
\if :{?to}   \else \set to   '\'2026-12-03\'' \endif

\echo ''
\echo '=== Period ==='
SELECT :from::date AS from_date, :to::date AS to_date;

\echo ''
\echo '=== 1. Revenue, from Daily EOD (the official record) ==='
SELECT
  count(*)                                   AS closings,
  sum(net_sales_fils)                        AS net_sales_fils,
  sum(cash_sales_fils)                       AS cash_fils,
  sum(card_sales_fils)                       AS card_fils,
  sum(benefitpay_sales_fils)                    AS benefitpay_fils
FROM daily_closings
WHERE report_date BETWEEN :from::date AND :to::date
  AND status = 'approved';

\echo ''
\echo '=== 2. COGS and losses, from the usage ledger ==='
\echo '    (the line the 1,000-row cap was truncating)'
SELECT
  source_type,
  count(*)                                        AS rows,
  sum(COALESCE(restated_cogs_fils, cogs_fils))    AS cogs_fils
FROM inventory_usage
WHERE occurred_on BETWEEN :from::date AND :to::date
GROUP BY source_type
ORDER BY 3 DESC NULLS LAST;

\echo ''
\echo '=== 3. Expenses, by recognition date ==='
SELECT count(*) AS expenses, sum(total_fils) AS amount_fils
FROM expenses
WHERE recognised_on BETWEEN :from::date AND :to::date;

\echo ''
\echo '=== 4. Cash balances, all time, from the ledger ==='
\echo '    Nothing is period-filtered here: a balance is every movement ever.'
SELECT
  account,
  sum(CASE WHEN direction = 'in'  THEN amount_fils ELSE 0 END) AS in_fils,
  sum(CASE WHEN direction = 'out' THEN amount_fils ELSE 0 END) AS out_fils,
  sum(CASE WHEN direction = 'in'  THEN amount_fils
           ELSE -amount_fils END)                              AS balance_fils
FROM cash_movements
GROUP BY account
ORDER BY account;

\echo ''
\echo '=== 5. Settlements: accrued, retired, outstanding ==='
\echo '    outstanding = accrued - retired. Before the migration this read'
\echo '    5,520,729 fils because receipts never retired an accrual.'
SELECT
  channel,
  count(*)                                  AS days,
  sum(expected_fils)                        AS accrued_fils,
  sum(retired_fils)                         AS retired_fils,
  sum(expected_fils) - sum(retired_fils)    AS outstanding_fils,
  count(*) FILTER (WHERE status = 'received') AS days_settled
FROM settlements
GROUP BY channel
ORDER BY 5 DESC;

\echo ''
\echo '=== 6. Receipts that could not be placed against any accrued day ==='
\echo '    Money in that exceeds what was ever accrued for that channel.'
SELECT
  p.channel,
  count(*)                                               AS receipts,
  sum(p.amount_fils)                                     AS received_fils,
  sum(p.amount_fils) - COALESCE(sum(a.placed), 0)        AS unplaced_fils
FROM settlement_payments p
LEFT JOIN (
  SELECT settlement_payment_id, sum(amount_fils) AS placed
  FROM settlement_allocations GROUP BY 1
) a ON a.settlement_payment_id = p.id
WHERE p.kind = 'payout'
GROUP BY p.channel
HAVING sum(p.amount_fils) - COALESCE(sum(a.placed), 0) <> 0
ORDER BY 4 DESC;

\echo ''
\echo '=== 7. The P&L, assembled ==='
WITH rev AS (
  SELECT COALESCE(sum(net_sales_fils), 0) AS v FROM daily_closings
   WHERE report_date BETWEEN :from::date AND :to::date AND status = 'approved'
), cogs AS (
  SELECT COALESCE(sum(COALESCE(restated_cogs_fils, cogs_fils)), 0) AS v
    FROM inventory_usage
   WHERE occurred_on BETWEEN :from::date AND :to::date
     AND source_type IN ('pos_import', 'complimentary')
), losses AS (
  SELECT COALESCE(sum(COALESCE(restated_cogs_fils, cogs_fils)), 0) AS v
    FROM inventory_usage
   WHERE occurred_on BETWEEN :from::date AND :to::date
     AND source_type IN ('waste', 'count')
), exp AS (
  SELECT COALESCE(sum(total_fils), 0) AS v FROM expenses
   WHERE recognised_on BETWEEN :from::date AND :to::date
), dfee AS (
  SELECT COALESCE(sum(accrued_fee_fils), 0) AS v FROM settlements
   WHERE sales_date BETWEEN :from::date AND :to::date AND channel = 'delivery'
), ofee AS (
  SELECT COALESCE(sum(p.amount_fils), 0) AS v FROM settlement_payments p
   WHERE p.kind <> 'payout'
     -- `feeReachesPl` lives in TypeScript (src/lib/calculations/settlement-fees.ts)
     -- and is inlined here on purpose: this check exists to agree with the
     -- application independently, so it must not call the application's own
     -- rule. An untyped fee reaches nothing; a delivery order commission is
     -- already inside the accrual and would double-count.
     AND p.fee_kind IS NOT NULL
     AND NOT (p.channel = 'delivery' AND p.fee_kind = 'order_commission')
     AND COALESCE(p.period_to, p.received_on) BETWEEN :from::date AND :to::date
), opl AS (
  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0) AS v
    FROM cash_movements
   WHERE affects_pl
     -- Expense postings are excluded: the expense itself is already a line of
     -- this P&L, and its cash movement is the same money leaving. Counting
     -- both is the double-count the guard in the roadmap names explicitly.
     AND source_type IS DISTINCT FROM 'expense'
     AND occurred_on BETWEEN :from::date AND :to::date
)
SELECT rev.v AS revenue, cogs.v AS cogs, exp.v AS expenses,
       dfee.v AS delivery_fees, ofee.v AS other_fees, losses.v AS losses,
       opl.v AS other_pl,
       rev.v - cogs.v - exp.v - dfee.v - ofee.v - losses.v + opl.v AS net_profit_fils,
       round((rev.v - cogs.v - exp.v - dfee.v - ofee.v - losses.v + opl.v)
             / 1000.0, 3) AS net_profit_bhd
FROM rev, cogs, exp, dfee, ofee, losses, opl;

\echo ''
\echo '=== 8. What the cap was hiding: the same COGS, capped at 1,000 rows ==='
\echo '    If these two agree, the pagination fix is not doing anything and'
\echo '    something is wrong with this check.'
WITH capped AS (
  SELECT COALESCE(sum(COALESCE(restated_cogs_fils, cogs_fils)), 0) AS v
    FROM (SELECT * FROM inventory_usage ORDER BY occurred_on, id LIMIT 1000) t
   WHERE occurred_on BETWEEN :from::date AND :to::date
     AND source_type IN ('pos_import', 'complimentary')
), full_read AS (
  SELECT COALESCE(sum(COALESCE(restated_cogs_fils, cogs_fils)), 0) AS v
    FROM inventory_usage
   WHERE occurred_on BETWEEN :from::date AND :to::date
     AND source_type IN ('pos_import', 'complimentary')
)
SELECT capped.v AS cogs_capped_at_1000, full_read.v AS cogs_full,
       full_read.v - capped.v AS hidden_by_the_cap
FROM capped, full_read;

-- ============================================================================
-- Sections 9-16 were added for the final pre-deployment regression check
-- (2026-12-08). The eight above cover revenue, COGS, expenses, cash,
-- settlements and the P&L; these cover the rest of the audit's ground, so that
-- a single run of this file is a complete financial fingerprint and two runs
-- can simply be diffed.
--
-- Every one is read-only and deterministically ordered, because the point is
-- that `diff before.txt after.txt` is empty. Nothing here calls an application
-- function: these recompute from the tables so that agreeing with the app is
-- evidence rather than tautology.
-- ============================================================================

\echo ''
\echo '=== 9. Supplier liabilities: what is owed, and what has been paid ==='
\echo '    An approved purchase that is not paid is a liability. A paid one'
\echo '    must have exactly one cash movement, or the ledger and the payable'
\echo '    disagree.'
SELECT
  COALESCE(s.name, '(no supplier)')                            AS supplier,
  count(*) FILTER (WHERE NOT p.is_paid)                        AS unpaid_count,
  COALESCE(sum(p.total_fils) FILTER (WHERE NOT p.is_paid), 0)  AS owed_fils,
  count(*) FILTER (WHERE p.is_paid)                            AS paid_count,
  COALESCE(sum(p.total_fils) FILTER (WHERE p.is_paid), 0)      AS paid_fils
FROM purchases p
LEFT JOIN suppliers s ON s.id = p.supplier_id
WHERE p.status = 'approved'
GROUP BY 1
ORDER BY 1;

SELECT
  count(*)                                              AS paid_purchases,
  count(*) FILTER (WHERE m.n IS NULL)                   AS paid_with_no_movement,
  count(*) FILTER (WHERE m.n > 1)                       AS paid_with_many_movements,
  COALESCE(sum(p.total_fils), 0)                        AS paid_fils,
  COALESCE(sum(m.amount), 0)                            AS movement_fils
FROM purchases p
LEFT JOIN (
  SELECT source_id, count(*) AS n, sum(amount_fils) AS amount
    FROM cash_movements WHERE source_type = 'purchase_payment'
   GROUP BY source_id
) m ON m.source_id = p.id
WHERE p.status = 'approved' AND p.is_paid;

\echo ''
\echo '=== 10. Weighted-average costing: the chain against the live position ==='
\echo '    inventory_cost_history is a positional chain. Its last row per item'
\echo '    must equal that item together with the running average, or the'
\echo '    valuation the reports read is not the one the ledger explains.'
WITH tip AS (
  SELECT DISTINCT ON (inventory_item_id)
         inventory_item_id, qty_after, value_after, avg_after
    FROM inventory_cost_history
   ORDER BY inventory_item_id, seq DESC
)
SELECT
  count(*)                                                       AS items_with_history,
  count(*) FILTER (WHERE t.qty_after   <> i.stock_base_qty)       AS qty_disagrees,
  count(*) FILTER (WHERE t.value_after <> i.stock_value_fils)     AS value_disagrees,
  count(*) FILTER (WHERE t.qty_after > 0 AND t.avg_after IS NOT NULL
                     AND round(t.avg_after, 6)
                      <> round(t.value_after::numeric / t.qty_after, 6))
                                                                 AS average_disagrees,
  count(*) FILTER (WHERE i.stock_base_qty < 0)                    AS items_negative
FROM tip t JOIN inventory_items i ON i.id = t.inventory_item_id;

\echo '    Total inventory valuation, and the chain''s own sum of deltas.'
SELECT
  (SELECT COALESCE(sum(stock_value_fils), 0) FROM inventory_items) AS live_value_fils,
  (SELECT COALESCE(sum(value_delta), 0) FROM inventory_cost_history)
                                                                   AS chain_sum_fils,
  (SELECT COALESCE(sum(stock_value_fils), 0) FROM inventory_items)
  - (SELECT COALESCE(sum(value_delta), 0) FROM inventory_cost_history)
                                                                   AS difference_fils;

\echo ''
\echo '=== 11. Historical fixed-cost restatements ==='
\echo '    A restatement is a reporting overlay: it writes restated_cogs_fils'
\echo '    and must never move stock or a cash movement.'
SELECT status, count(*) AS restatements,
       COALESCE(sum(new_rate_fils - old_rate_fils), 0) AS rate_delta_fils
FROM cost_restatements GROUP BY status ORDER BY status;

SELECT
  count(*)                                                AS usage_rows_restated,
  COALESCE(sum(cogs_fils), 0)                             AS original_cogs_fils,
  COALESCE(sum(restated_cogs_fils), 0)                    AS restated_cogs_fils,
  COALESCE(sum(restated_cogs_fils - cogs_fils), 0)        AS restatement_effect_fils
FROM inventory_usage WHERE restated_cogs_fils IS NOT NULL;

\echo ''
\echo '=== 12. Fees by kind, and which reach the P&L ==='
\echo '    A delivery order_commission is already inside the settlement'
\echo '    accrual, so counting it here as well is the double-count the'
\echo '    roadmap names. Everything else reaches the P&L once.'
SELECT
  p.channel,
  COALESCE(p.fee_kind, '(untyped)')          AS fee_kind,
  count(*)                                   AS entries,
  sum(p.amount_fils)                         AS amount_fils,
  CASE WHEN p.fee_kind IS NULL THEN 'no - untyped'
       WHEN p.channel = 'delivery' AND p.fee_kind = 'order_commission'
         THEN 'no - already accrued'
       ELSE 'yes' END                        AS reaches_pl
FROM settlement_payments p
WHERE p.kind <> 'payout'
GROUP BY p.channel, p.fee_kind
ORDER BY p.channel, 2;

\echo '    The delivery accrual itself, per platform, for comparison.'
SELECT COALESCE(platform, '(none)') AS platform,
       count(*) AS days, sum(accrued_fee_fils) AS accrued_fee_fils
FROM settlements WHERE channel = 'delivery'
GROUP BY 1 ORDER BY 1;

\echo ''
\echo '=== 13. Settlement allocations, per channel ==='
\echo '    allocated must equal retired, every day, every channel. A payout'
\echo '    allocated twice or a day retired beyond its accrual is the'
\echo '    duplicate-bank-movement class of error.'
-- Aggregated separately on purpose: joining settlements to its allocations and
-- summing both in one pass multiplies retired_fils by the number of allocation
-- rows on that day, which reads as a mismatch that is not there.
WITH per_channel AS (
  SELECT channel, count(*) AS days, sum(retired_fils) AS retired_fils
    FROM settlements GROUP BY channel
), alloc AS (
  SELECT s.channel, sum(a.amount_fils) AS allocated_fils
    FROM settlement_allocations a
    JOIN settlements s ON s.id = a.settlement_id
   GROUP BY s.channel
)
SELECT c.channel, c.days,
       COALESCE(a.allocated_fils, 0)                AS allocated_fils,
       c.retired_fils,
       COALESCE(a.allocated_fils, 0) - c.retired_fils AS difference_fils
  FROM per_channel c LEFT JOIN alloc a ON a.channel = c.channel
 ORDER BY c.channel;

SELECT
  count(*) FILTER (WHERE s.retired_fils > s.expected_fils)        AS days_over_retired,
  count(*) FILTER (WHERE s.status = 'received'
                     AND s.retired_fils < s.expected_fils)        AS received_but_short,
  (SELECT count(*) FROM (
     SELECT settlement_payment_id, settlement_id, count(*) AS n
       FROM settlement_allocations GROUP BY 1, 2 HAVING count(*) > 1) d)
                                                                  AS duplicate_allocations
FROM settlements s;

\echo ''
\echo '=== 14. Purchase and expense corrections ==='
\echo '    Every edit is kept. These counts are the audit trail''s size, and'
\echo '    must not shrink: a correction that erased its own record would show'
\echo '    up here as a smaller number than before the migration.'
SELECT kind, count(*) AS edits FROM expense_edits GROUP BY kind ORDER BY kind;

SELECT
  count(*)                                                   AS approved_purchases,
  count(*) FILTER (WHERE received_on IS DISTINCT FROM purchased_on)
                                                             AS received_on_differs,
  count(*) FILTER (WHERE paid_on IS NOT NULL
                     AND paid_on < purchased_on)             AS paid_before_received,
  count(*) FILTER (WHERE is_paid AND paid_method IS NULL)     AS paid_with_no_method
FROM purchases WHERE status = 'approved';

\echo ''
\echo '=== 15. Transaction dates and period locking ==='
SELECT COALESCE(max(locked_through)::text, '(no lock)') AS locked_through,
       count(*) AS locks FROM period_locks;

\echo '    Rows dated inside a locked period, by table. These are legitimate'
\echo '    history; the lock stops NEW writes, it does not delete anything.'
WITH l AS (SELECT max(locked_through) AS d FROM period_locks)
SELECT 'daily_closings' AS table_name,
       count(*) FILTER (WHERE report_date <= (SELECT d FROM l)) AS rows_in_locked_period
  FROM daily_closings
UNION ALL SELECT 'expenses',
       count(*) FILTER (WHERE recognised_on <= (SELECT d FROM l)) FROM expenses
UNION ALL SELECT 'cash_movements',
       count(*) FILTER (WHERE occurred_on <= (SELECT d FROM l)) FROM cash_movements
UNION ALL SELECT 'inventory_usage',
       count(*) FILTER (WHERE occurred_on <= (SELECT d FROM l)) FROM inventory_usage
ORDER BY 1;

\echo ''
\echo '=== 16. Duplicate transaction protection ==='
\echo '    The partial unique indexes are the protection. These counts prove'
\echo '    no duplicate slipped in before they existed, and that a genuine'
\echo '    repeat of the same amount on the same day is still allowed.'
SELECT 'settlement_payments' AS table_name,
       count(*) AS rows,
       count(DISTINCT idempotency_key) FILTER (WHERE idempotency_key IS NOT NULL)
         AS distinct_keys,
       count(*) FILTER (WHERE idempotency_key IS NOT NULL) AS rows_with_key
  FROM settlement_payments
UNION ALL
SELECT 'expenses', count(*),
       count(DISTINCT idempotency_key) FILTER (WHERE idempotency_key IS NOT NULL),
       count(*) FILTER (WHERE idempotency_key IS NOT NULL) FROM expenses
UNION ALL
SELECT 'register_cash_outs', count(*),
       count(DISTINCT idempotency_key) FILTER (WHERE idempotency_key IS NOT NULL),
       count(*) FILTER (WHERE idempotency_key IS NOT NULL) FROM register_cash_outs
ORDER BY 1;

\echo ''
\echo '=== 17. Row counts, every financial table ==='
\echo '    The crudest check and the most useful: nothing was deleted.'
SELECT 'cash_movements' AS table_name, count(*) AS rows FROM cash_movements
UNION ALL SELECT 'daily_closings', count(*) FROM daily_closings
UNION ALL SELECT 'daily_closing_delivery_lines', count(*) FROM daily_closing_delivery_lines
UNION ALL SELECT 'expenses', count(*) FROM expenses
UNION ALL SELECT 'expense_edits', count(*) FROM expense_edits
UNION ALL SELECT 'expense_lines', count(*) FROM expense_lines
UNION ALL SELECT 'inventory_cost_history', count(*) FROM inventory_cost_history
UNION ALL SELECT 'inventory_count_items', count(*) FROM inventory_count_items
UNION ALL SELECT 'inventory_counts', count(*) FROM inventory_counts
UNION ALL SELECT 'inventory_usage', count(*) FROM inventory_usage
UNION ALL SELECT 'purchases', count(*) FROM purchases
UNION ALL SELECT 'purchase_items', count(*) FROM purchase_items
UNION ALL SELECT 'settlements', count(*) FROM settlements
UNION ALL SELECT 'settlement_allocations', count(*) FROM settlement_allocations
UNION ALL SELECT 'settlement_payments', count(*) FROM settlement_payments
UNION ALL SELECT 'waste_logs', count(*) FROM waste_logs
ORDER BY 1;
