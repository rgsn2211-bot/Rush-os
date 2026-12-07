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
