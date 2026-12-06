-- ============================================================================
-- Rush OS — Historical corrections: PREVIEW ONLY
--
--   scripts/staging.sh corrections [--db-url URL]
--
-- Read-only. Every statement here is a SELECT. It writes nothing, changes
-- nothing, and is safe to run against production — in fact that is where it is
-- most useful, because these are decisions about production's own data.
--
-- It shows what Part A would change, and leaves every decision to the owner.
-- Nothing in Part A is applied by any migration or by any code in this branch.
--
-- A1  the register and bank corrections the owner has already verified
-- A2  the 33 days with a counted zero, each with the evidence to classify it
-- A3  the salary filed under Rent
-- A4  the investigations that need a bank statement
-- --  the Talabat 180.000 row, and why it must not be reclassified whole
-- ============================================================================

\pset tuples_only off
\pset border 2

\echo ''
\echo '=============================================================='
\echo ' A1 — register and bank: the three verified transactions'
\echo '=============================================================='
\echo 'Nothing below is applied. These are the corrections the owner'
\echo 'confirmed against reality; the arithmetic is shown so it can be'
\echo 'checked before anything is posted.'
\echo ''

SELECT
  'current recorded balances' AS what,
  (SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_fils
                            ELSE -amount_fils END), 0)
     FROM cash_movements WHERE account='register') AS register_fils,
  (SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_fils
                            ELSE -amount_fils END), 0)
     FROM cash_movements WHERE account='bank') AS bank_fils;

-- A1.1 — an expense whose method says Cash but which was paid from the bank.
-- Identified by shape rather than by a hardcoded id, so this preview still
-- works on a staging copy and on production alike.
\echo ''
\echo '-- A1.1  large "Cash" expenses that overdrew the register --'
SELECT e.id,
       e.recognised_on,
       e.method,
       e.account,
       e.total_fils,
       (SELECT COALESCE(SUM(CASE WHEN m2.direction='in' THEN m2.amount_fils
                                 ELSE -m2.amount_fils END), 0)
          FROM cash_movements m2
         WHERE m2.account='register'
           AND m2.occurred_on < e.recognised_on) AS register_before_fils,
       'move to bank: register +' || e.total_fils
         || ', bank -' || e.total_fils AS proposed
FROM expenses e
WHERE e.account = 'register'
  AND e.total_fils > 50000
ORDER BY e.total_fils DESC;

-- A1.2 — an approved cash-out with no movement behind it. The money left the
-- till; the ledger never recorded it.
\echo ''
\echo '-- A1.2  approved cash-outs with no cash movement --'
SELECT co.id, co.kind, co.amount_fils, co.reason,
       co.reviewed_at::date AS approved_on,
       'post the missing debit: register -' || co.amount_fils AS proposed
FROM register_cash_outs co
WHERE co.status = 'approved'
  AND NOT EXISTS (
    SELECT 1 FROM cash_movements m
    WHERE m.source_type = 'register_cash_out' AND m.source_id = co.id)
ORDER BY co.reviewed_at;

-- A1.3 — payments that share an amount and a date. NOT duplicates to remove:
-- the owner verified the real pair as both genuine. Listed so that anyone
-- tempted to deduplicate by value sees what they would be deleting.
\echo ''
\echo '-- A1.3  payments sharing an amount and a date (KEEP: value is not identity) --'
SELECT channel, COALESCE(platform,'-') AS platform, received_on,
       amount_fils, count(*) AS how_many,
       'keep both — verified genuine' AS decision
FROM settlement_payments
WHERE kind = 'payout'
GROUP BY channel, platform, received_on, amount_fils
HAVING count(*) > 1
ORDER BY amount_fils DESC;

\echo ''
\echo '=============================================================='
\echo ' A2 — the days that recorded a counted zero'
\echo '=============================================================='
\echo 'A zero is not automatically a missing count: a day with no cash'
\echo 'trading can legitimately count an empty till. The two kinds are'
\echo 'separated below. ONLY the days the owner marks become NULL; a'
\echo 'legitimate zero stays 0 and keeps its variance.'
\echo ''

SELECT
  CASE WHEN cash_sales_fils = 0
       THEN 'zero counted AND no cash sales — a genuine empty till is plausible'
       ELSE 'zero counted BUT cash was taken — likely a missed count'
  END AS classification,
  count(*) AS days,
  SUM(cash_variance_fils) AS variance_fils
FROM daily_closings
WHERE cash_counted_fils = 0
GROUP BY 1
ORDER BY days DESC;

\echo ''
\echo '-- the days that took cash and still counted zero: decide each one --'
SELECT c.report_date,
       c.cash_sales_fils,
       c.cash_orders,
       c.total_orders,
       c.status,
       COALESCE(p.display_name, '(unknown)') AS submitted_by,
       c.cash_variance_fils
FROM daily_closings c
LEFT JOIN profiles p ON p.id = c.created_by
WHERE c.cash_counted_fils = 0 AND c.cash_sales_fils > 0
ORDER BY c.report_date;

\echo ''
\echo '-- the days that took no cash: a zero count is plausible, verify in bulk --'
SELECT min(report_date) AS first_day, max(report_date) AS last_day,
       count(*) AS days,
       SUM(cash_variance_fils) AS variance_fils_these_days_generate
FROM daily_closings
WHERE cash_counted_fils = 0 AND cash_sales_fils = 0;

\echo ''
\echo '=============================================================='
\echo ' A3 — expense categories'
\echo '=============================================================='
\echo 'Totals are correct; only the breakdown is wrong. A salary filed'
\echo 'under Rent moves between categories and changes no total.'
\echo ''

SELECT l.category,
       count(*) AS lines,
       SUM(l.amount_fils) AS amount_fils,
       -- A recurring same-amount line described as a salary but filed
       -- elsewhere is the shape to look for.
       SUM(CASE WHEN l.description ILIKE '%salar%' THEN l.amount_fils ELSE 0 END)
         AS of_which_looks_like_salary
FROM expense_lines l
GROUP BY l.category
ORDER BY amount_fils DESC;

\echo ''
\echo '-- lines whose description disagrees with their category --'
SELECT e.recognised_on, l.category, l.description, l.amount_fils,
       'recategorise to Salaries' AS proposed
FROM expense_lines l
JOIN expenses e ON e.id = l.expense_id
WHERE l.description ILIKE '%salar%' AND l.category <> 'Salaries'
ORDER BY e.recognised_on;

\echo ''
\echo '=============================================================='
\echo ' A4 — what needs a bank statement before anything is posted'
\echo '=============================================================='
\echo ''

SELECT s.channel,
       SUM(s.expected_fils) AS accrued_fils,
       SUM(s.retired_fils) AS retired_fils,
       SUM(s.expected_fils) - SUM(s.retired_fils) AS outstanding_fils,
       (SELECT max(received_on) FROM settlement_payments sp
         WHERE sp.kind='payout' AND sp.channel = s.channel) AS last_payout,
       (SELECT COALESCE(SUM(expected_fils),0) FROM settlements s2
         WHERE s2.channel = s.channel AND s2.sales_date >= DATE '2026-12-01')
         AS accrued_since_1_dec
FROM settlements s
GROUP BY s.channel
ORDER BY outstanding_fils DESC;

\echo ''
\echo 'Read these three differently. A gap with a recent payout and a lot'
\echo 'accrued since is timing. A gap whose last payout is months old and'
\echo 'which has accrued almost nothing lately is not timing, and nothing'
\echo 'should be posted against it until the statement explains it.'
\echo ''

\echo '-- balance adjustments currently inside the P&L --'
SELECT ba.id, ba.checked_on, ba.account, ba.expected_fils, ba.counted_fils,
       ba.counted_fils - ba.expected_fils AS diff_fils, ba.note,
       'verify against the statement before accepting as a loss' AS proposed
FROM balance_adjustments ba
ORDER BY abs(ba.counted_fils - ba.expected_fils) DESC;

\echo ''
\echo '-- zero-cost receipts still awaiting review: DO NOT APPROVE AS IS --'
\echo 'Approving one of these adds stock at zero value and drags the item''s'
\echo 'weighted average down with it. The new validator refuses a zero-cost'
\echo 'line, so these have to be corrected rather than waved through.'
SELECT p.id, p.purchased_on, p.status,
       it.name AS item, pi.base_qty, pi.unit_cost_fils,
       it.stock_base_qty AS item_stock_now,
       it.stock_value_fils AS item_value_now
FROM purchases p
JOIN purchase_items pi ON pi.purchase_id = p.id
JOIN inventory_items it ON it.id = pi.inventory_item_id
WHERE p.status = 'needs_review' AND pi.unit_cost_fils = 0
ORDER BY p.purchased_on, it.name;

\echo ''
\echo '=============================================================='
\echo ' The Talabat charge — why it must not be retyped whole'
\echo '=============================================================='
\echo ''

SELECT sp.platform,
       sp.fee_type AS owner_label,
       sp.fee_kind AS typed_as,
       sp.amount_fils AS charge_fils,
       sp.period_from, sp.period_to,
       (sp.period_to - sp.period_from + 1) AS window_days,
       -- What the platform's own per-order commission already accrued over the
       -- same window. If the recorded charge were commission too, this would be
       -- the same money twice.
       (SELECT COALESCE(SUM(s.accrued_fee_fils), 0)
          FROM settlements s
         WHERE s.channel='delivery' AND s.platform = sp.platform
           AND s.sales_date BETWEEN sp.period_from AND sp.period_to)
         AS already_accrued_in_window_fils,
       -- A flat monthly subscription over the same window, at 25 BHD.
       (25000 * (1 + (EXTRACT(YEAR FROM sp.period_to)::int * 12
                      + EXTRACT(MONTH FROM sp.period_to)::int)
                   - (EXTRACT(YEAR FROM sp.period_from)::int * 12
                      + EXTRACT(MONTH FROM sp.period_from)::int)))::bigint
         AS subscription_would_be_fils
FROM settlement_payments sp
WHERE sp.kind = 'commission' AND sp.channel = 'delivery'
  AND sp.amount_fils >= 50000
ORDER BY sp.amount_fils DESC;

\echo ''
\echo 'If the charge is much larger than a subscription over the same'
\echo 'window, it is a mixture and retyping it whole would overstate the'
\echo 'subscription and understate profit. Split it against the platform''s'
\echo 'statements instead: one subscription entry for the verified monthly'
\echo 'charge, and the remainder typed for whatever it turns out to be.'
\echo ''
\echo '--- end of preview. Nothing above changed any data. ---'
