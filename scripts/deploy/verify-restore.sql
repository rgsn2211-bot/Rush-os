-- Verify that a restored backup is COMPLETE, not merely present.
--
-- Run it against production, then against the database the backup was restored
-- into, and compare the two outputs. It is read-only.
--
-- It does three distinct jobs, because a backup can fail in three ways:
--
--   1. RAISES if any required public table is missing, or if any financially
--      load-bearing column is missing. The script itself fails -- psql exits
--      non-zero under ON_ERROR_STOP -- so a hole is caught even by someone who
--      never looks at the diff. A row count that happens to match elsewhere
--      does NOT excuse a missing table.
--   2. Emits per-table row AND column counts, plus the sum of every money
--      column, so the diff against production proves the VALUES arrived and not
--      just the right number of rows.
--   3. Ends with VERIFY_COMPLETE = 1. A run that died part-way has no sentinel,
--      so a truncated or empty output file can never be mistaken for a pass by
--      a diff that finds nothing to report.
--
-- The money sums are computed on the machine running this and are never
-- committed; keep the output files with the dump, not in the repo.
\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
\pset fieldsep ' = '

-- Every table the shop's financial and audit history lives in. A backup
-- missing any one of these is not a backup.
CREATE TEMP VIEW required_table AS
SELECT t FROM unnest(ARRAY[
  'cash_movements',
  'daily_closing_delivery_lines',
  'daily_closings',
  'expense_edits',
  'expense_lines',
  'expenses',
  'inventory_cost_history',
  'inventory_count_items',
  'inventory_counts',
  'inventory_items',
  'inventory_usage',
  'profiles',
  'purchase_items',
  'purchases',
  'settlement_allocations',
  'settlement_payments',
  'settlements',
  'suppliers',
  'waste_logs'
]) AS t;

-- 1a. Presence. relkind 'r'/'p' only: a view by the same name is not the table.
DO $req$
DECLARE v_missing text;
BEGIN
  SELECT string_agg(t, ', ' ORDER BY t) INTO v_missing
    FROM required_table
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = required_table.t
        AND c.relkind IN ('r', 'p'));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION
      'RESTORE INCOMPLETE: required public tables missing: %', v_missing;
  END IF;
END $req$;

-- 1b. The columns the money is actually in. A table can restore as a shell.
DO $cols$
DECLARE v_missing text;
BEGIN
  SELECT string_agg(spec, ', ' ORDER BY spec) INTO v_missing
    FROM unnest(ARRAY[
      'cash_movements.amount_fils', 'cash_movements.account',
      'cash_movements.direction', 'cash_movements.affects_pl',
      'daily_closings.net_sales_fils', 'daily_closings.report_date',
      'daily_closings.status',
      'expenses.total_fils', 'expenses.recognised_on', 'expenses.account',
      'inventory_cost_history.seq', 'inventory_cost_history.value_delta',
      'inventory_cost_history.qty_after', 'inventory_cost_history.value_after',
      'inventory_count_items.value_fils',
      'inventory_count_items.variance_base_qty',
      'inventory_count_items.excluded_at',
      'inventory_counts.effective_on', 'inventory_counts.status',
      'inventory_items.stock_base_qty', 'inventory_items.stock_value_fils',
      'inventory_usage.cogs_fils', 'inventory_usage.usage_class',
      'inventory_usage.source_type', 'inventory_usage.occurred_on',
      'profiles.role',
      'purchases.total_fils', 'purchases.purchased_on', 'purchases.status',
      'settlement_allocations.amount_fils',
      'settlement_payments.amount_fils', 'settlement_payments.fee_kind',
      'settlements.expected_fils', 'settlements.retired_fils',
      'settlements.accrued_fee_fils',
      'waste_logs.value_fils', 'waste_logs.effective_on'
    ]) AS spec
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name  = split_part(spec, '.', 1)
        AND c.column_name = split_part(spec, '.', 2));
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION
      'RESTORE INCOMPLETE: required columns missing: %', v_missing;
  END IF;
END $cols$;

-- 2. Rows, columns and money, one deterministic line each.
SELECT 'ROWS ' || t, n FROM (
  SELECT 'cash_movements' AS t, count(*) AS n FROM cash_movements
  UNION ALL SELECT 'daily_closing_delivery_lines', count(*) FROM daily_closing_delivery_lines
  UNION ALL SELECT 'daily_closings', count(*) FROM daily_closings
  UNION ALL SELECT 'expense_edits', count(*) FROM expense_edits
  UNION ALL SELECT 'expense_lines', count(*) FROM expense_lines
  UNION ALL SELECT 'expenses', count(*) FROM expenses
  UNION ALL SELECT 'inventory_cost_history', count(*) FROM inventory_cost_history
  UNION ALL SELECT 'inventory_count_items', count(*) FROM inventory_count_items
  UNION ALL SELECT 'inventory_counts', count(*) FROM inventory_counts
  UNION ALL SELECT 'inventory_items', count(*) FROM inventory_items
  UNION ALL SELECT 'inventory_usage', count(*) FROM inventory_usage
  UNION ALL SELECT 'profiles', count(*) FROM profiles
  UNION ALL SELECT 'purchase_items', count(*) FROM purchase_items
  UNION ALL SELECT 'purchases', count(*) FROM purchases
  UNION ALL SELECT 'settlement_allocations', count(*) FROM settlement_allocations
  UNION ALL SELECT 'settlement_payments', count(*) FROM settlement_payments
  UNION ALL SELECT 'settlements', count(*) FROM settlements
  UNION ALL SELECT 'suppliers', count(*) FROM suppliers
  UNION ALL SELECT 'waste_logs', count(*) FROM waste_logs
) r ORDER BY 1;

SELECT 'COLS ' || c.table_name, count(*)
  FROM information_schema.columns c
  JOIN required_table ON required_table.t = c.table_name
 WHERE c.table_schema = 'public'
 GROUP BY c.table_name
 ORDER BY 1;

-- Money sums. Row counts can match while values are wrong; these cannot.
SELECT 'SUM ' || k, v FROM (
  SELECT 'cash_movements.amount_fils' AS k, coalesce(sum(amount_fils), 0) AS v FROM cash_movements
  UNION ALL SELECT 'daily_closings.net_sales_fils', coalesce(sum(net_sales_fils), 0) FROM daily_closings
  UNION ALL SELECT 'expenses.total_fils', coalesce(sum(total_fils), 0) FROM expenses
  UNION ALL SELECT 'inventory_cost_history.value_delta', coalesce(sum(value_delta), 0) FROM inventory_cost_history
  UNION ALL SELECT 'inventory_count_items.value_fils', coalesce(sum(value_fils), 0) FROM inventory_count_items
  UNION ALL SELECT 'inventory_items.stock_value_fils', coalesce(sum(stock_value_fils), 0) FROM inventory_items
  UNION ALL SELECT 'inventory_usage.cogs_fils', coalesce(sum(cogs_fils), 0) FROM inventory_usage
  UNION ALL SELECT 'purchases.total_fils', coalesce(sum(total_fils), 0) FROM purchases
  UNION ALL SELECT 'settlement_allocations.amount_fils', coalesce(sum(amount_fils), 0) FROM settlement_allocations
  UNION ALL SELECT 'settlement_payments.amount_fils', coalesce(sum(amount_fils), 0) FROM settlement_payments
  UNION ALL SELECT 'settlements.expected_fils', coalesce(sum(expected_fils), 0) FROM settlements
  UNION ALL SELECT 'settlements.retired_fils', coalesce(sum(retired_fils), 0) FROM settlements
  UNION ALL SELECT 'waste_logs.value_fils', coalesce(sum(value_fils), 0) FROM waste_logs
) s ORDER BY 1;

SELECT 'TABLES_PRESENT', count(*) FROM required_table;

-- Must be the last line. No sentinel, no pass.
SELECT 'VERIFY_COMPLETE', 1;
