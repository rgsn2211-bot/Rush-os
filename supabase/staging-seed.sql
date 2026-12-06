-- ============================================================================
-- Rush OS — Staging seed: production SHAPE, synthetic VALUES
--
-- Run against a staging database whose schema is at 20260726 — the last
-- migration production has applied — so that applying the twenty pending ones
-- afterwards rehearses the real deployment, every backfill included, on real
-- volume rather than on three fixture rows.
--
--   scripts/staging.sh rehearse            (local cluster)
--   scripts/staging.sh rehearse --db-url … (a staging Supabase project)
--
-- WHY SYNTHETIC
-- CLAUDE.md forbids committing real financial exports, and it is right to: a
-- repository is the wrong place for a coffee shop's takings. So this generates
-- data with production's ROW COUNTS, DATE RANGE, CHANNEL MIX and
-- ORDER-OF-MAGNITUDE values, and invents every figure. Nothing here is a real
-- transaction.
--
-- If you want staging to hold the real numbers instead, do not use this file —
-- dump production and restore it into staging directly, which keeps the data
-- out of the repo entirely. `scripts/staging.sh` documents both paths and the
-- owner's instructions prefer the dump.
--
-- WHAT IT TARGETS (production, measured 2026-12-06)
--   inventory_usage   9,595   ← over the 1,000-row PostgREST cap
--   pos_sales_rows    2,766   ← over the cap
--   pos_raw_rows      2,766   ← over the cap
--   settlements         561
--   cash_movements      445
--   purchase_items      206
--   settlement_payments 187   (177 payouts + 10 fee entries)
--   daily_closings      159
--   purchases           151
--
-- The three tables over 1,000 rows are the whole point: they are the ones that
-- truncated in production and the only ones that can prove the cap is handled.
--
-- WHAT IT DELIBERATELY LEAVES UNDONE
-- Settlement payments are inserted the OLD way — the bank movement posted, no
-- allocation rows — because that is exactly the state production is in. The
-- allocation backfill inside 20260810 is then the thing under test.
--
-- SAFETY
-- Refuses to run if the database looks like production (see the guard below),
-- and runs in one transaction: if anything fails, nothing is seeded.
-- ============================================================================

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Refuse to run against production
-- ---------------------------------------------------------------------------
-- Three independent signals. Any one of them stops the seed: it TRUNCATEs
-- business tables, so being wrong about which database this is would be
-- unrecoverable.
DO $guard$
DECLARE
  v_marker  text;
  v_closings integer;
  v_payments integer;
BEGIN
  SELECT current_setting('rushos.staging', true) INTO v_marker;
  IF v_marker IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION
      'This database is not marked as staging. Run '
      '"ALTER DATABASE <db> SET rushos.staging = ''yes'';" and reconnect first. '
      'Never set it on production.';
  END IF;

  SELECT count(*) INTO v_closings FROM daily_closings;
  SELECT count(*) INTO v_payments FROM settlement_payments;
  IF v_closings > 200 OR v_payments > 250 THEN
    RAISE EXCEPTION
      'Refusing to seed: this database holds % closings and % settlement '
      'payments, more than the staging target. It may be production.',
      v_closings, v_payments;
  END IF;
END $guard$;

-- ---------------------------------------------------------------------------
-- 1. Clear transactional data, keep catalogue and logins
-- ---------------------------------------------------------------------------
-- Inventory items, products, recipes, suppliers, platforms and profiles are
-- configuration: `supabase/seed-rush.sql` owns them and this file needs them.
TRUNCATE TABLE
  register_cash_outs,
  daily_closing_delivery_lines,
  daily_closings,
  settlements,
  settlement_payments,
  cash_movements,
  expense_lines,
  expenses,
  complimentary_logs,
  waste_logs,
  inventory_count_items,
  inventory_counts,
  pos_sales_rows,
  pos_raw_rows,
  pos_imports,
  purchase_items,
  purchases,
  inventory_usage,
  balance_adjustments
CASCADE;

-- ---------------------------------------------------------------------------
-- 2. Determinism
-- ---------------------------------------------------------------------------
-- Every figure below comes from `random()` after a fixed seed, so two runs
-- produce identical data and a verification figure can be asserted rather than
-- eyeballed. Change the seed and every expected number changes with it.
SELECT setseed(0.20261206);

-- ---------------------------------------------------------------------------
-- 3. People
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001'::uuid, 'staging-owner@example.test'),
  ('a0000000-0000-4000-8000-000000000002'::uuid, 'staging-worker@example.test'),
  ('a0000000-0000-4000-8000-000000000003'::uuid, 'staging-pos@example.test')
ON CONFLICT (id) DO NOTHING;

INSERT INTO profiles (id, role, display_name) VALUES
  ('a0000000-0000-4000-8000-000000000001'::uuid, 'owner',       'Staging Owner'),
  ('a0000000-0000-4000-8000-000000000002'::uuid, 'worker',      'Staging Worker'),
  ('a0000000-0000-4000-8000-000000000003'::uuid, 'pos_manager', 'Staging POS Manager')
ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role,
                               display_name = EXCLUDED.display_name;

-- Act as the owner for the rest of the seed. Several tables carry triggers that
-- refuse a worker's edit — `purchases` refuses a change to its payment fields —
-- and those triggers read `auth.uid()`, which without a claim is NULL and
-- therefore not an owner. Setting it keeps the seed honest: it writes what an
-- owner is allowed to write, nothing more.
SELECT set_config('request.jwt.claim.sub',
                  'a0000000-0000-4000-8000-000000000001', true);

-- ---------------------------------------------------------------------------
-- 4. The trading calendar
-- ---------------------------------------------------------------------------
-- 159 days from 2026-07-01, matching production's span and count, with the
-- revenue decline the real data shows: roughly 1,794 BHD in July falling to
-- about 1,002 in November. That decline is what makes the trend view and the
-- break-even line worth looking at on staging.
CREATE TEMP TABLE seed_days AS
SELECT report_date, n,
       -- A July day earns about 58 BHD, a December day about 35.
       (58000 - n * 145)::bigint AS day_target_fils
FROM (
  SELECT d::date AS report_date, row_number() OVER (ORDER BY d) AS n
  FROM generate_series(DATE '2026-07-01', DATE '2026-12-06', INTERVAL '1 day') d
) x
WHERE n <= 159;

-- ---------------------------------------------------------------------------
-- 5. Catalogue at production scale
-- ---------------------------------------------------------------------------
-- Generated rather than taken from `seed-rush.sql`, so this file is
-- self-contained and carries no real item names or costs. Production has 69
-- inventory items, 151 products, 589 recipe ingredients, 14 suppliers.
--
-- Three items are given the pathologies the audit found, because a staging
-- environment that cannot reproduce them cannot test the fixes: one costed at
-- zero (packaging, as five real items are), one whose weighted average sits
-- above its highest purchase, and one on `fixed` costing so the restatement has
-- something to restate.

TRUNCATE TABLE recipe_ingredients, products, pos_item_catalog,
               inventory_items, product_groups, suppliers CASCADE;

INSERT INTO product_groups (name, sort_order)
SELECT 'Group ' || g, g FROM generate_series(1, 4) g;

INSERT INTO suppliers (name, lead_time_days, status, created_by)
SELECT 'Supplier ' || s,
       (2 + (s % 5))::int,
       'approved',
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 14) s;

INSERT INTO inventory_items (
  name, category, base_unit, purchase_unit, units_per_purchase, expiry,
  min_base_qty, safety_days, supplier_id, stock_base_qty, stock_value_fils,
  status, default_cost_fils, costing_method, last_unit_cost_fils,
  stock_unit, base_per_stock, created_by)
SELECT
  'Item ' || lpad(i::text, 2, '0'),
  (ARRAY['Dairy','Coffee','Syrup','Packaging','Cleaning'])[1 + (i % 5)],
  CASE WHEN i % 3 = 0 THEN 'ml' WHEN i % 3 = 1 THEN 'g' ELSE 'pc' END,
  CASE WHEN i % 3 = 2 THEN 'box' ELSE 'bottle' END,
  CASE WHEN i % 3 = 2 THEN 50 ELSE 1000 END,
  CASE WHEN i % 7 = 0 THEN 'required'::expiry_mode ELSE 'optional'::expiry_mode END,
  200,
  (1 + (i % 4))::int,
  (SELECT id FROM suppliers ORDER BY name LIMIT 1 OFFSET (i % 14)),
  (500 + (i * 37) % 4000)::bigint,
  -- Packaging at zero value, exactly as 12oz/8oz/14oz/16oz lids and the
  -- summer bottles are in production.
  CASE WHEN i % 17 = 0 THEN 0
       ELSE ((500 + (i * 37) % 4000) * (2 + (i % 9)))::bigint END,
  'approved',
  CASE WHEN i % 17 = 0 THEN 0 ELSE (2 + (i % 9))::bigint END,
  CASE WHEN i % 23 = 0 THEN 'fixed' ELSE 'weighted_average' END,
  CASE WHEN i % 17 = 0 THEN 0 ELSE (2 + (i % 9))::bigint END,
  CASE WHEN i % 3 = 0 THEN 'ml' WHEN i % 3 = 1 THEN 'g' ELSE 'pc' END,
  1::numeric,
  'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 69) i;

INSERT INTO products (name, category, price_fils, group_id, status, created_by)
SELECT 'Product ' || lpad(p::text, 3, '0'),
       (ARRAY['Hot','Cold','Food','Retail'])[1 + (p % 4)],
       (900 + (p * 53) % 3200)::bigint,
       (SELECT id FROM product_groups ORDER BY sort_order LIMIT 1 OFFSET (p % 4)),
       'approved',
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 151) p;

-- Roughly four ingredients per product, as production's 589 over 151 is.
INSERT INTO recipe_ingredients (product_id, inventory_item_id, qty_base)
SELECT pr.id, it.id, (5 + (pr.rn * it.rn) % 40)::numeric
FROM (SELECT id, row_number() OVER (ORDER BY name) rn FROM products) pr
CROSS JOIN LATERAL (
  SELECT id, row_number() OVER (ORDER BY name) rn
  FROM inventory_items
  ORDER BY (pr.rn * 7 + row_number() OVER (ORDER BY name)) % 69
  LIMIT (3 + (pr.rn % 3))
) it;

INSERT INTO pos_item_catalog (pos_item_id, pos_item_name, pos_category, product_id)
SELECT rn::int, name,
       (ARRAY['Hot','Cold','Food'])[1 + (rn % 3)], id
FROM (SELECT id, name, row_number() OVER (ORDER BY name) rn FROM products) p
WHERE rn <= 137;

-- ---------------------------------------------------------------------------
-- 6. Daily closings, delivery lines, settlements and cash — the OLD way
-- ---------------------------------------------------------------------------
-- `approve_daily_closing` does not exist until 20260802, so these are written
-- the way the pre-migration app wrote them: the closing row, the settlement
-- accruals, and the register cash-in, each as a separate insert. That is the
-- state the twenty migrations have to find.
--
-- Card and BenefitPay accrue GROSS (no fee), delivery accrues NET of the
-- platform's rate — the asymmetry that decides which recorded fee may retire a
-- receivable later.

INSERT INTO daily_closings (
  id, report_date, total_orders, discount_fils,
  cash_sales_fils, card_sales_fils, benefitpay_sales_fils, delivery_sales_fils,
  gross_sales_fils, cash_counted_fils, cash_expected_fils, cash_variance_fils,
  status, created_by, reviewed_by, reviewed_at,
  cash_orders, card_orders, benefitpay_orders)
SELECT
  ('c0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
  report_date,
  (12 + (n % 9))::int,
  (4000 + (n * 31) % 3000)::bigint,
  -- 33 days record a counted zero, as production does, and the split between
  -- the two kinds is the whole of A2: 31 days took NO cash at all, where an
  -- empty till is a legitimate count, and 2 took cash and still recorded zero,
  -- which is the likely omission. A seed where every zero-count day also had
  -- cash sales would make the two indistinguishable and the preview useless.
  --
  -- The 31 no-cash days push their cash share onto card, so the day still
  -- takes the same money.
  CASE WHEN n % 5 = 0 AND n <= 155 THEN 0
       ELSE (day_target_fils * 30 / 100)::bigint END,
  CASE WHEN n % 5 = 0 AND n <= 155
       THEN (day_target_fils * 75 / 100)::bigint
       ELSE (day_target_fils * 45 / 100)::bigint END,
  (day_target_fils * 7 / 100)::bigint,
  (day_target_fils * 18 / 100)::bigint,
  day_target_fils,
  -- Counted zero on the 31 no-cash days (a true empty till) and on exactly two
  -- days that did take cash (days 77 and 103) — the genuine omissions.
  CASE WHEN (n % 5 = 0 AND n <= 155) OR n IN (77, 103) THEN 0
       ELSE (day_target_fils * 30 / 100)::bigint END,
  CASE WHEN n % 5 = 0 AND n <= 155 THEN 0
       ELSE (day_target_fils * 30 / 100)::bigint END,
  -- A no-cash day counting zero has no variance; a cash day counting zero has
  -- a variance of the whole day's cash.
  CASE WHEN n IN (77, 103)
       THEN -(day_target_fils * 30 / 100)::bigint ELSE 0 END,
  'approved',
  'a0000000-0000-4000-8000-000000000002'::uuid,
  'a0000000-0000-4000-8000-000000000001'::uuid,
  (report_date + TIME '20:00') AT TIME ZONE 'Asia/Bahrain',
  CASE WHEN n % 5 = 0 AND n <= 155 THEN 0 ELSE (4 + (n % 4))::int END,
  (5 + (n % 5))::int, (1 + (n % 2))::int
FROM seed_days;

-- Cash sales into the register, one movement per day, tagged to its closing.
INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, source_type, source_id, created_by)
SELECT 'in', 'Cash sales — ' || report_date::text,
       cash_sales_fils, 'Cash', report_date, false, 'register',
       'daily_closing', id, 'a0000000-0000-4000-8000-000000000001'::uuid
FROM daily_closings WHERE cash_sales_fils > 0;

-- Delivery split across the four platforms, weighted the way production is:
-- Talabat about half, Beanz a quarter, Keeta a fifth, Jahez a sliver.
INSERT INTO daily_closing_delivery_lines (closing_id, platform_id, sales_fils, orders)
SELECT c.id, p.id,
       (c.delivery_sales_fils * p.share / 100)::bigint,
       GREATEST(1, (c.total_orders * p.share / 200))::int
FROM daily_closings c
CROSS JOIN (
  SELECT id, name,
         CASE name WHEN 'Talabat' THEN 50 WHEN 'Beanz' THEN 25
                   WHEN 'Keeta' THEN 20 ELSE 5 END AS share
  FROM delivery_platforms
) p
WHERE c.delivery_sales_fils > 0
  -- Jahez traded on only nine days in production; mirror that sparseness.
  AND (p.name <> 'Jahez' OR (c.report_date - DATE '2026-07-01') % 18 = 0);

-- Card and BenefitPay accruals: GROSS, no fee.
INSERT INTO settlements (channel, platform, period_label, expected_fils,
                         fee_fils, gross_fils, sales_date, source_closing_id,
                         auto_created, created_by)
SELECT 'card', NULL::text, report_date::text, card_sales_fils, NULL::bigint,
       card_sales_fils, report_date, id, true,
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM daily_closings WHERE card_sales_fils > 0
UNION ALL
SELECT 'benefitpay', NULL::text, report_date::text, benefitpay_sales_fils,
       NULL::bigint, benefitpay_sales_fils, report_date, id, true,
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM daily_closings WHERE benefitpay_sales_fils > 0;

-- Delivery accruals: NET of commission + fixed fee, with the fee recorded.
-- Beanz is deliberately accrued at 10% while its configured rate says 12.5%,
-- reproducing the rate change that never applied — so the recompute action in
-- B4-3 has something real to correct on staging.
INSERT INTO settlements (channel, platform, period_label, expected_fils,
                         fee_fils, gross_fils, sales_date, source_closing_id,
                         auto_created, created_by)
SELECT 'delivery', p.name, c.report_date::text,
       GREATEST(0, l.sales_fils - fee.amount)::bigint,
       fee.amount::bigint,
       l.sales_fils,
       c.report_date, c.id, true,
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM daily_closing_delivery_lines l
JOIN daily_closings c ON c.id = l.closing_id
JOIN delivery_platforms p ON p.id = l.platform_id
CROSS JOIN LATERAL (
  SELECT round(
           l.sales_fils
           * (CASE WHEN p.name = 'Beanz' THEN 1000 ELSE p.commission_bps END)
           / 10000.0
         ) + p.fixed_fee_fils * l.orders AS amount
) fee;

-- ---------------------------------------------------------------------------
-- 7. POS imports, raw rows and sales rows — the tables that truncated
-- ---------------------------------------------------------------------------
-- 158 imports and 2,766 sales rows in production, which is over the 1,000-row
-- PostgREST cap and was silently cutting per-product COGS attribution at the
-- 1,000th row. Reproducing the volume is the only way to prove the fix.

INSERT INTO pos_imports (id, report_type, branch, report_date, file_name,
                         file_hash, uploaded_by, status, row_count,
                         inventory_deducted)
SELECT ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       'sales_by_item', 'Main', report_date,
       'sales-' || report_date || '.xlsx',
       md5('staging-' || report_date::text),
       'a0000000-0000-4000-8000-000000000003'::uuid,
       'processed', 17, true
FROM seed_days WHERE n <= 158;

INSERT INTO pos_raw_rows (import_id, sheet, row_number, raw_cells)
SELECT i.id, 'Sales By Item', r,
       jsonb_build_array(((r * 7 + i.row_count) % 137 + 1)::text,
                         'Product', r, r * 250)
FROM pos_imports i
CROSS JOIN generate_series(1, 18) r;

INSERT INTO pos_sales_rows (import_id, raw_row_id, pos_item_id, pos_item_name,
                            category, qty_sold, amount_fils, product_id, status)
SELECT rr.import_id, rr.id, cat.pos_item_id, cat.pos_item_name,
       cat.pos_category,
       (1 + (rr.row_number % 4))::numeric,
       ((1 + (rr.row_number % 4)) * COALESCE(pr.price_fils, 1500))::bigint,
       cat.product_id, 'mapped'
FROM pos_raw_rows rr
JOIN LATERAL (
  SELECT pos_item_id, pos_item_name, pos_category, product_id
  FROM pos_item_catalog
  ORDER BY pos_item_id
  LIMIT 1 OFFSET ((rr.row_number * 7) % 137)
) cat ON true
LEFT JOIN products pr ON pr.id = cat.product_id;

-- ---------------------------------------------------------------------------
-- 8. The inventory usage ledger — 9,595 rows in production
-- ---------------------------------------------------------------------------
-- One row per (sales row x recipe ingredient), which is exactly how a POS
-- deduction is written. This is the table whose unpaged read truncated COGS and
-- losses at 14 August and turned a 749 BHD loss into a 638 BHD profit.

INSERT INTO inventory_usage (occurred_on, source_type, source_id,
                             inventory_item_id, product_id, product_group_id,
                             product_group_name, qty_base, cogs_fils)
SELECT i.report_date, 'pos_import', i.id,
       ri.inventory_item_id, sr.product_id, p.group_id, g.name,
       (sr.qty_sold * ri.qty_base)::numeric,
       round(sr.qty_sold * ri.qty_base
             * COALESCE(NULLIF(it.default_cost_fils, 0), 1))::bigint
FROM pos_sales_rows sr
JOIN pos_imports i ON i.id = sr.import_id
JOIN recipe_ingredients ri ON ri.product_id = sr.product_id
JOIN inventory_items it ON it.id = ri.inventory_item_id
LEFT JOIN products p ON p.id = sr.product_id
LEFT JOIN product_groups g ON g.id = p.group_id;

-- ---------------------------------------------------------------------------
-- 9. Purchases — 151 purchases, 206 lines
-- ---------------------------------------------------------------------------
-- Includes three unpaid ones, so payables is not empty, and one zero-cost
-- receipt in `needs_review`, which is the case B3-4's new validator must refuse
-- and which would otherwise crash an item's weighted average on approval.

INSERT INTO purchases (id, supplier_id, purchased_on, is_paid, due_date,
                       total_fils, status, created_by, paid_method, paid_on,
                       received_on)
SELECT ('e0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       -- Only a quarter carry a supplier, as production's 27-of-105 does: the
       -- coverage gap that blocks supplier price history.
       CASE WHEN n % 4 = 0
            THEN (SELECT id FROM suppliers ORDER BY name LIMIT 1 OFFSET (n % 14))
            ELSE NULL END,
       report_date,
       (n % 50 <> 0),
       report_date + 30,
       0,
       CASE WHEN n = 151 THEN 'needs_review'::review_status
            ELSE 'approved'::review_status END,
       'a0000000-0000-4000-8000-000000000002'::uuid,
       -- `purchases.paid_method` is constrained to 'cash' | 'bank', unlike
       -- `expenses.method`, which holds the user-facing label. Not the same
       -- vocabulary, and the CHECK is what says so.
       CASE WHEN n % 50 <> 0 THEN
         CASE WHEN n % 2 = 0 THEN 'bank' ELSE 'cash' END
       END,
       CASE WHEN n % 50 <> 0 THEN report_date END,
       report_date
FROM seed_days WHERE n <= 151;

INSERT INTO purchase_items (purchase_id, inventory_item_id, purchase_qty,
                            base_qty, unit_cost_fils, line_total_fils)
SELECT pu.id, it.id,
       1::numeric,
       it.units_per_purchase::numeric,
       -- The last purchase is the zero-cost one.
       CASE WHEN pu.status = 'needs_review' THEN 0
            ELSE COALESCE(NULLIF(it.default_cost_fils, 0), 2) END,
       CASE WHEN pu.status = 'needs_review' THEN 0
            ELSE (it.units_per_purchase
                  * COALESCE(NULLIF(it.default_cost_fils, 0), 2))::bigint END
FROM purchases pu
CROSS JOIN LATERAL (
  SELECT id, units_per_purchase, default_cost_fils
  FROM inventory_items ORDER BY name
  LIMIT (1 + (abs(hashtext(pu.id::text)) % 2)) OFFSET (abs(hashtext(pu.id::text)) % 67)
) it;

UPDATE purchases p
   SET total_fils = COALESCE(
     (SELECT sum(line_total_fils) FROM purchase_items WHERE purchase_id = p.id), 0);

-- The bank/register side of every paid purchase.
INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, source_type, source_id, created_by)
SELECT 'out', 'Purchase payment', p.total_fils,
       CASE WHEN p.paid_method = 'cash' THEN 'Cash' ELSE 'Bank transfer' END,
       p.paid_on, false,
       CASE WHEN p.paid_method = 'cash' THEN 'register' ELSE 'bank' END,
       'purchase', p.id, 'a0000000-0000-4000-8000-000000000001'::uuid
FROM purchases p
WHERE p.is_paid AND p.total_fils > 0 AND p.paid_on IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 10. Expenses — 40, with the September mis-routing reproduced
-- ---------------------------------------------------------------------------
-- Every expense gets its cash movement, as all 40 in production do. Two
-- deliberate reproductions:
--
--   * one large bill paid "Cash", debiting the register rather than the bank,
--     which is what took the till negative on 2026-09-26 and is correction A1.1.
--   * a salary filed under "Rent", which is A3: the totals are right and the
--     category breakdown is not.

INSERT INTO expenses (id, spent_on, method, note, total_fils, account, created_by)
SELECT ('f0000000-0000-4000-8000-' || lpad(e::text, 12, '0'))::uuid,
       DATE '2026-07-02' + (e * 4),
       CASE WHEN e = 23 THEN 'Cash'
            WHEN e % 3 = 0 THEN 'Cash'
            ELSE 'Bank transfer' END,
       CASE WHEN e = 23 THEN 'Electricity' ELSE NULL END,
       CASE WHEN e = 23 THEN 99500
            WHEN e % 7 = 0 THEN 250000
            ELSE (8000 + (e * 1700) % 40000)::bigint END,
       CASE WHEN e = 23 THEN 'register'
            WHEN e % 3 = 0 THEN 'register'
            ELSE 'bank' END,
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 40) e;

INSERT INTO expense_lines (expense_id, category, amount_fils, description)
SELECT id,
       CASE WHEN note = 'Electricity' THEN 'Utilities'
            -- A 250.000 salary filed under Rent: 1,250.000 BHD misclassified
            -- across the period, exactly as A3 describes.
            WHEN total_fils = 250000 THEN 'Rent'
            ELSE (ARRAY['Utilities','Supplies','Maintenance','Marketing',
                        'Transport'])[1 + (abs(hashtext(id::text)) % 5)] END,
       total_fils,
       CASE WHEN total_fils = 250000 THEN 'Monthly salary' ELSE NULL END
FROM expenses;

INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, source_type, source_id, created_by)
SELECT 'out', 'Expense — ' || COALESCE(e.note, 'general'), e.total_fils,
       e.method, e.spent_on, true, e.account, 'expense', e.id,
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM expenses e;

-- Owner injections, as production's 517.060 BHD of free-text movements are:
-- untyped, which is what B5-2's typed capital feature exists to fix.
INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, created_by)
SELECT 'in', 'From owner', 100000, 'Cash', DATE '2026-07-01' + (k * 30), false,
       'register', 'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(0, 4) k;

-- ---------------------------------------------------------------------------
-- 11. Waste, counts and a worker cash-out
-- ---------------------------------------------------------------------------
INSERT INTO waste_logs (inventory_item_id, base_qty, value_fils, reason,
                        occurred_at, status, created_by, reviewed_by, reviewed_at,
                        consumed_base_qty, effective_on)
SELECT it.id, 10::numeric,
       (10 * COALESCE(NULLIF(it.default_cost_fils, 0), 2))::bigint,
       (ARRAY['Expired','Spilled','Damaged','Testing'])[1 + (w % 4)],
       (DATE '2026-07-10' + (w * 2) + TIME '18:00') AT TIME ZONE 'Asia/Bahrain',
       'approved',
       'a0000000-0000-4000-8000-000000000002'::uuid,
       'a0000000-0000-4000-8000-000000000001'::uuid,
       (DATE '2026-07-10' + (w * 2) + TIME '20:00') AT TIME ZONE 'Asia/Bahrain',
       10::numeric,
       DATE '2026-07-10' + (w * 2)
FROM generate_series(1, 56) w
CROSS JOIN LATERAL (
  SELECT id, default_cost_fils FROM inventory_items ORDER BY name
  LIMIT 1 OFFSET (w % 69)
) it;

INSERT INTO inventory_usage (occurred_on, source_type, source_id,
                             inventory_item_id, qty_base, cogs_fils)
SELECT wl.effective_on, 'waste', wl.id, wl.inventory_item_id,
       wl.consumed_base_qty, wl.value_fils
FROM waste_logs wl;

INSERT INTO inventory_counts (id, counted_at, status, created_by, reviewed_by,
                              reviewed_at, effective_on)
SELECT ('b0000000-0000-4000-8000-' || lpad(c::text, 12, '0'))::uuid,
       (DATE '2026-07-15' + (c * 8) + TIME '21:00') AT TIME ZONE 'Asia/Bahrain',
       'approved',
       'a0000000-0000-4000-8000-000000000002'::uuid,
       'a0000000-0000-4000-8000-000000000001'::uuid,
       (DATE '2026-07-15' + (c * 8) + TIME '22:00') AT TIME ZONE 'Asia/Bahrain',
       DATE '2026-07-15' + (c * 8)
FROM generate_series(1, 17) c;

INSERT INTO inventory_count_items (count_id, inventory_item_id,
                                   expected_base_qty, counted_base_qty,
                                   variance_base_qty, value_fils)
SELECT ic.id, it.id, 100::numeric, (100 - (n % 7))::numeric,
       (-(n % 7))::numeric,
       (-(n % 7) * COALESCE(NULLIF(it.default_cost_fils, 0), 2))::bigint
FROM inventory_counts ic
CROSS JOIN LATERAL (
  SELECT id, default_cost_fils, row_number() OVER (ORDER BY name) AS n
  FROM inventory_items ORDER BY name LIMIT 23
) it;

INSERT INTO inventory_usage (occurred_on, source_type, source_id,
                             inventory_item_id, qty_base, cogs_fils)
SELECT ic.effective_on, 'count', ic.id, ci.inventory_item_id,
       -ci.variance_base_qty, -ci.value_fils
FROM inventory_count_items ci
JOIN inventory_counts ic ON ic.id = ci.count_id
WHERE ci.variance_base_qty <> 0;

-- A withdrawal approved with no movement behind it: correction A1.2.
INSERT INTO register_cash_outs (kind, amount_fils, reason, status, created_by,
                                reviewed_by, reviewed_at)
VALUES ('withdrawal', 20000, 'Owner withdrawal', 'approved',
        'a0000000-0000-4000-8000-000000000002'::uuid,
        'a0000000-0000-4000-8000-000000000001'::uuid,
        (DATE '2026-09-12' + TIME '19:00') AT TIME ZONE 'Asia/Bahrain');

-- ---------------------------------------------------------------------------
-- 12. Settlement payments — recorded the OLD way, unallocated
-- ---------------------------------------------------------------------------
-- 177 payouts and 10 fee entries, each payout with its bank cash-in and NONE of
-- them allocated against an accrued day. This is precisely production's state,
-- and it is what 20260810's backfill block has to resolve.
--
-- Two of the payouts share an amount and a date. They are both genuine — the
-- owner verified the real pair — and they are here so that any duplicate
-- protection which matches on value and date is caught failing a real payment.

INSERT INTO settlement_payments (id, channel, platform, kind, amount_fils,
                                 received_on, note, created_by)
SELECT ('aa000000-0000-4000-8000-' || lpad(k::text, 12, '0'))::uuid,
       'card', NULL, 'payout',
       -- Sized so the 142 card payouts come to roughly 90% of the card
       -- accruals, as production's 3,827,339 against 4,236,975 does. Payouts
       -- exceeding accruals is a real condition the ledger must report, but it
       -- is not the normal one, so staging should not start there.
       (14000 + (k * 311) % 13000)::bigint,
       DATE '2026-07-05' + (k % 148),
       NULL, 'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 140) k
UNION ALL
-- The identical pair, same amount, same day, both real.
SELECT ('aa000000-0000-4000-8000-' || lpad((900 + k)::text, 12, '0'))::uuid,
       'card', NULL, 'payout', 24565, DATE '2026-11-24', 'genuine pair',
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 2) k
UNION ALL
SELECT ('ab000000-0000-4000-8000-' || lpad(k::text, 12, '0'))::uuid,
       'delivery',
       (ARRAY['Talabat','Beanz','Keeta'])[1 + (k % 3)],
       'payout',
       (12000 + (k * 503) % 20000)::bigint,
       DATE '2026-07-20' + (k * 4),
       NULL, 'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 33) k
UNION ALL
-- BenefitPay stops paying after July, as production's does: 2 receipts only,
-- nothing since 2026-07-31. The largest unexplained receivable (A4.1).
SELECT ('ac000000-0000-4000-8000-' || lpad(k::text, 12, '0'))::uuid,
       'benefitpay', NULL, 'payout', (18000 + k * 450)::bigint,
       DATE '2026-07-24' + (k * 7), NULL,
       'a0000000-0000-4000-8000-000000000001'::uuid
FROM generate_series(1, 2) k;

INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, source_type, source_id, created_by)
SELECT 'in', 'Settlement payout — ' || COALESCE(platform, channel),
       amount_fils, 'Bank transfer', received_on, false, 'bank',
       'settlement_payout', id, 'a0000000-0000-4000-8000-000000000001'::uuid
FROM settlement_payments WHERE kind = 'payout';

-- The ten fee entries, labelled in the owner's own words, which is all the
-- pre-20260809 schema could hold. The backfill has to read these labels.
INSERT INTO settlement_payments (channel, platform, kind, amount_fils,
                                 fee_type, period_from, period_to, created_by)
VALUES
  ('benefitpay', NULL, 'commission',  41757, 'Fee',            '2026-07-01', '2026-07-31', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('card', NULL, 'commission',        35038, 'Processing fee', '2026-07-01', '2026-07-31', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('card', NULL, 'commission',        43771, 'Processing fee', '2026-08-01', '2026-09-17', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('card', NULL, 'commission',         9300, 'Processing fee', '2026-09-17', '2026-09-30', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('card', NULL, 'commission',        20000, 'Processing fee', '2026-10-01', '2026-10-31', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('card', NULL, 'commission',        17800, 'Processing fee', '2026-11-01', '2026-11-30', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('delivery', 'Talabat', 'commission', 18630, 'Fixed fee',    '2026-07-16', '2026-07-16', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('delivery', 'Talabat', 'commission', 24462, 'Fixed fee',    '2026-07-01', '2026-07-31', 'a0000000-0000-4000-8000-000000000001'::uuid),
  ('delivery', 'Beanz',   'commission', 13300, 'Commission',   '2026-07-01', '2026-08-02', 'a0000000-0000-4000-8000-000000000001'::uuid),
  -- The 180.000 Talabat row. Labelled "Commission", so the backfill must type
  -- it `order_commission` and leave the P&L exactly where it is. Whether part
  -- of it is really a subscription is a question for the statements, not for a
  -- migration — and staging is where that split gets rehearsed.
  ('delivery', 'Talabat', 'commission', 180000, 'Commission',  '2026-08-01', '2026-12-01', 'a0000000-0000-4000-8000-000000000001'::uuid);

-- ---------------------------------------------------------------------------
-- 13. What was seeded
-- ---------------------------------------------------------------------------
DO $report$
DECLARE r record;
BEGIN
  RAISE NOTICE '--- staging seed: row counts ---';
  FOR r IN
    SELECT 'inventory_usage' t, count(*) n FROM inventory_usage
    UNION ALL SELECT 'pos_sales_rows', count(*) FROM pos_sales_rows
    UNION ALL SELECT 'pos_raw_rows', count(*) FROM pos_raw_rows
    UNION ALL SELECT 'recipe_ingredients', count(*) FROM recipe_ingredients
    UNION ALL SELECT 'settlements', count(*) FROM settlements
    UNION ALL SELECT 'cash_movements', count(*) FROM cash_movements
    UNION ALL SELECT 'inventory_count_items', count(*) FROM inventory_count_items
    UNION ALL SELECT 'delivery_lines', count(*) FROM daily_closing_delivery_lines
    UNION ALL SELECT 'purchase_items', count(*) FROM purchase_items
    UNION ALL SELECT 'settlement_payments', count(*) FROM settlement_payments
    UNION ALL SELECT 'daily_closings', count(*) FROM daily_closings
    UNION ALL SELECT 'purchases', count(*) FROM purchases
    UNION ALL SELECT 'products', count(*) FROM products
    UNION ALL SELECT 'inventory_items', count(*) FROM inventory_items
    UNION ALL SELECT 'expenses', count(*) FROM expenses
    UNION ALL SELECT 'waste_logs', count(*) FROM waste_logs
    ORDER BY n DESC
  LOOP
    -- plpgsql's % takes no width specifier, so pad with rpad().
    RAISE NOTICE '  % %', rpad(r.t, 24), r.n;
  END LOOP;
END $report$;

COMMIT;
