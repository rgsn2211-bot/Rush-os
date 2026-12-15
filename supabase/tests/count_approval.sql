-- ============================================================================
-- Approving a count is one transaction (apply_count_approval / 20260819)
--
-- Run with:  scripts/dev-db.sh test
--
-- Approving a 68-item count was up to 273 separate PostgREST writes with
-- nothing around them. A failure part-way left some items reconciled and the
-- rest not, the count still pending, and — the shelf and its ledger row being
-- two calls — possibly a quantity that moved with nothing to explain it.
-- Pressing approve again then applied the finished lines a SECOND time.
--
-- The plan is computed in src/services/inventory-count.ts and the service tests
-- assert it. This file asserts what the database does with it, which is the
-- half no stub can reach: the transaction, the row locks, the staleness guard
-- and the status gate.
--
-- Shares one database with the other files, so everything is namespaced a0..
-- and nothing here depends on another file's rows.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

CREATE OR REPLACE FUNCTION ok(p_pass boolean, p_what text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_pass THEN RAISE NOTICE 'ok  %', p_what;
  ELSE RAISE EXCEPTION 'FAIL  %', p_what; END IF;
END $$;

-- Rebuild the a0.. fixtures from scratch. Each case starts from a known shelf.
CREATE OR REPLACE FUNCTION a0_reset() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM inventory_usage         WHERE source_id IN
    ('a0300000-0000-4000-8000-000000000001'::uuid,
     'a0300000-0000-4000-8000-000000000002'::uuid);
  DELETE FROM inventory_cost_history  WHERE inventory_item_id IN
    ('a0100000-0000-4000-8000-000000000001'::uuid,
     'a0100000-0000-4000-8000-000000000002'::uuid);
  DELETE FROM inventory_count_items   WHERE count_id IN
    ('a0300000-0000-4000-8000-000000000001'::uuid,
     'a0300000-0000-4000-8000-000000000002'::uuid);
  DELETE FROM inventory_counts        WHERE id IN
    ('a0300000-0000-4000-8000-000000000001'::uuid,
     'a0300000-0000-4000-8000-000000000002'::uuid);
  DELETE FROM purchase_items WHERE purchase_id IN
    ('a0200000-0000-4000-8000-000000000001'::uuid);
  DELETE FROM purchases      WHERE id IN
    ('a0200000-0000-4000-8000-000000000001'::uuid);

  -- Two items: 10 L of milk at 0.500 fils/ml, 100 cups at 20 fils each.
  UPDATE inventory_items
     SET stock_base_qty = 10000, stock_value_fils = 5000,
         last_unit_cost_fils = 0.5
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  UPDATE inventory_items
     SET stock_base_qty = 100, stock_value_fils = 2000,
         last_unit_cost_fils = 20
   WHERE id = 'a0100000-0000-4000-8000-000000000002'::uuid;

  INSERT INTO inventory_cost_history
    (inventory_item_id, occurred_on, source_type, qty_delta, value_delta,
     qty_after, value_after, avg_after)
  VALUES
    ('a0100000-0000-4000-8000-000000000001'::uuid, '2026-11-01', 'opening',
     10000, 5000, 10000, 5000, 0.5),
    ('a0100000-0000-4000-8000-000000000002'::uuid, '2026-11-01', 'opening',
     100, 2000, 100, 2000, 20);

  INSERT INTO inventory_counts (id, status, effective_on, created_by, counted_at)
  VALUES ('a0300000-0000-4000-8000-000000000001'::uuid, 'needs_review',
          '2026-12-01', 'a0000000-0000-4000-8000-00000000000b'::uuid,
          '2026-12-01T18:00:00Z');

  INSERT INTO inventory_count_items
    (id, count_id, inventory_item_id, expected_base_qty, counted_base_qty,
     variance_base_qty, value_fils)
  VALUES
    ('a0400000-0000-4000-8000-000000000001'::uuid,
     'a0300000-0000-4000-8000-000000000001'::uuid,
     'a0100000-0000-4000-8000-000000000001'::uuid, 10000, 9000, 0, 0),
    ('a0400000-0000-4000-8000-000000000002'::uuid,
     'a0300000-0000-4000-8000-000000000001'::uuid,
     'a0100000-0000-4000-8000-000000000002'::uuid, 100, 90, 0, 0);
END $$;

-- The plan the service would compute for that count: 1 L of milk missing at
-- the live average (0.500 -> 500 fils) and 10 cups missing at 20 (200 fils).
CREATE OR REPLACE FUNCTION a0_plan() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000001',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000001',
      'value_fils', -500, 'writes_stock', true,
      'qty_delta', -1000, 'value_delta', -500,
      'unit_cost_fils', 0.5, 'occurred_on', '2026-12-01',
      'qty_before', 10000, 'value_before', 5000,
      'usage', jsonb_build_object(
        'qty_base', 1000, 'cogs_fils', 500, 'usage_class', 'shrinkage')),
    jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000002',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000002',
      'value_fils', -200, 'writes_stock', true,
      'qty_delta', -10, 'value_delta', -200,
      'unit_cost_fils', 20, 'occurred_on', '2026-12-01',
      'qty_before', 100, 'value_before', 2000,
      'usage', jsonb_build_object(
        'qty_base', 10, 'cogs_fils', 200, 'usage_class', 'shrinkage'))
  );
$$;

CREATE OR REPLACE FUNCTION a0_guard() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'max_seq', (SELECT coalesce(max(seq), 0) FROM inventory_cost_history
                 WHERE inventory_item_id IN
                   ('a0100000-0000-4000-8000-000000000001'::uuid,
                    'a0100000-0000-4000-8000-000000000002'::uuid)),
    'pending_purchases', coalesce((
      SELECT jsonb_agg(DISTINCT p.id::text || ':' || p.purchased_on::text)
        FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
       WHERE p.status = 'needs_review' AND pi.inventory_item_id IN
         ('a0100000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000002'::uuid)), '[]'::jsonb),
    'pending_waste', coalesce((
      SELECT jsonb_agg(DISTINCT w.id::text || ':' ||
             coalesce(w.effective_on, w.occurred_at::date)::text)
        FROM waste_logs w
       WHERE w.status = 'needs_review' AND w.inventory_item_id IN
         ('a0100000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000002'::uuid)), '[]'::jsonb),
    -- `id:purchased_on:effective_at`, mirroring check_count_guard as replaced
    -- by 20260820. `-` stands for a time nobody recorded, so that a receipt
    -- gaining its FIRST time is a change the guard sees.
    'receipt_dates', coalesce((
      SELECT jsonb_agg(DISTINCT p.id::text || ':' || p.purchased_on::text
             || ':' || coalesce(
                  (extract(epoch from p.effective_at) * 1000)::bigint::text,
                  '-'))
        FROM inventory_cost_history h JOIN purchases p ON p.id = h.source_id
       WHERE h.inventory_item_id IN
         ('a0100000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000002'::uuid)
         AND h.source_type IN ('purchase', 'purchase_reverse')), '[]'::jsonb)
  );
$$;

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-00000000000a'::uuid, 'approve-owner@example.test'),
  ('a0000000-0000-4000-8000-00000000000b'::uuid, 'approve-worker@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
  WHERE id = 'a0000000-0000-4000-8000-00000000000a'::uuid;
UPDATE profiles SET role = 'worker'
  WHERE id = 'a0000000-0000-4000-8000-00000000000b'::uuid;

INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, status, created_by)
VALUES
  ('a0100000-0000-4000-8000-000000000001'::uuid, 'Approve Milk', 'ml', 'L',
   1000, 'case', 12, 0, 0, 'approved',
   'a0000000-0000-4000-8000-00000000000a'::uuid),
  ('a0100000-0000-4000-8000-000000000002'::uuid, 'Approve Cups', 'pc', 'pc',
   1, 'sleeve', 50, 0, 0, 'approved',
   'a0000000-0000-4000-8000-00000000000a'::uuid)
ON CONFLICT (id) DO NOTHING;

-- ===========================================================================
-- 1. A plan is applied exactly as written.
-- ===========================================================================
DO $t$
DECLARE
  v_qty numeric; v_val bigint; v_hist int; v_use int; v_status review_status;
  v_lineval bigint; v_avg numeric; v_note text;
BEGIN
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);

  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9000 AND v_val = 4500,
    'the shelf moved by the plan''s delta (' || v_qty || '/' || v_val || ')');

  SELECT qty_delta, avg_after, note INTO v_qty, v_avg, v_note
    FROM inventory_cost_history
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid
     AND inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = -1000 AND v_avg = 0.5,
    'its ledger row carries the delta and the average it left (' || v_avg || ')');
  PERFORM ok(v_note = 'reconciled to a physical count',
    'and says what moved the stock');

  SELECT count(*) INTO v_hist FROM inventory_cost_history
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_use FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_hist = 2 AND v_use = 2,
    'both lines wrote one ledger row and one usage row each');

  SELECT value_fils INTO v_lineval FROM inventory_count_items
   WHERE id = 'a0400000-0000-4000-8000-000000000002'::uuid;
  PERFORM ok(v_lineval = -200, 'each line carries its own value');

  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_status = 'approved', 'and the count is approved');

  -- The invariant everything rests on, re-checked after a real approval.
  SELECT sum(qty_delta) INTO v_qty FROM inventory_cost_history
   WHERE inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = (SELECT stock_base_qty FROM inventory_items
                       WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid),
    'the ledger still explains the shelf exactly');
END $t$;

-- ===========================================================================
-- 2. ROLLBACK. A failure part-way applies none of it.
--
--    The second line carries an impossible usage_class, so it fails the CHECK
--    on inventory_usage AFTER the first line has already written the shelf,
--    its ledger row and its line value. Before this was one transaction, that
--    first line stayed applied and the count stayed pending — approve again
--    and the milk was deducted twice.
-- ===========================================================================
DO $t$
DECLARE
  v_qty numeric; v_val bigint; v_hist int; v_use int; v_lineval bigint;
  v_status review_status; v_err text; v_bad jsonb;
BEGIN
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);

  v_bad := jsonb_set(a0_plan(), '{1,usage,usage_class}', '"not_a_class"'::jsonb);

  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      v_bad, a0_guard(), 'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;

  PERFORM ok(v_err IS NOT NULL, 'the bad line failed the call');

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 10000 AND v_val = 5000,
    'the FIRST line''s stock write was rolled back too ('
    || v_qty || '/' || v_val || ')');

  SELECT count(*) INTO v_hist FROM inventory_cost_history
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_use FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_hist = 0 AND v_use = 0, 'neither ledger kept a row');

  SELECT value_fils INTO v_lineval FROM inventory_count_items
   WHERE id = 'a0400000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_lineval = 0, 'no line value was left behind');

  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_status = 'needs_review',
    'and the count is still waiting, so the owner can try again');
END $t$;

-- ===========================================================================
-- 3. RETRY. The same approval arriving twice adjusts once.
--
--    This is also the concurrent case: the status is read FOR UPDATE, so a
--    second approval either queues behind the first or arrives after it, and
--    in both cases finds the status the first one left.
-- ===========================================================================
DO $t$
DECLARE v_qty numeric; v_hist int; v_err text;
BEGIN
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);

  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);

  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;

  PERFORM ok(v_err LIKE '%COUNT_NOT_PENDING%',
    'the second approval is refused by the status gate');

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9000,
    'the litre was deducted ONCE, not twice (' || v_qty || ')');

  SELECT count(*) INTO v_hist FROM inventory_cost_history
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_hist = 2, 'and the ledger holds one row per line, not two');
END $t$;

-- ===========================================================================
-- 4. The staleness guard, under the locks. Each input that can move the
--    expected position is checked, and each refusal writes nothing.
-- ===========================================================================
DO $t$
DECLARE v_err text; v_qty numeric; v_status review_status; v_guard jsonb;
BEGIN
  -- 4a. live stock moved between the plan and the write (a POS import landing)
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);
  UPDATE inventory_items SET stock_base_qty = 8000
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err LIKE '%COUNT_PREVIEW_STALE%',
    'a shelf that moved since the figures were computed is refused');
  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 8000 AND v_status = 'needs_review',
    'and nothing was written on the way out');

  -- 4b. a ledger movement that nets to zero: live stock is unchanged, so only
  --     the sequence catches it
  PERFORM a0_reset();
  INSERT INTO inventory_cost_history
    (inventory_item_id, occurred_on, source_type, qty_delta, value_delta,
     qty_after, value_after, avg_after)
  VALUES ('a0100000-0000-4000-8000-000000000001'::uuid, '2026-12-01',
          'pos_import', 0, 0, 10000, 5000, 0.5);
  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(),
      jsonb_set(a0_guard(), '{max_seq}',
                to_jsonb((a0_guard()->>'max_seq')::bigint - 1)),
      'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err LIKE '%COUNT_PREVIEW_STALE%',
    'a ledger row that changed no quantity is still caught');

  -- 4c. a receipt awaiting approval appeared after the figures were computed
  PERFORM a0_reset();
  INSERT INTO purchases
    (id, purchased_on, is_paid, total_fils, status, created_by)
  VALUES ('a0200000-0000-4000-8000-000000000001'::uuid, '2026-12-01', false,
          7200, 'needs_review', 'a0000000-0000-4000-8000-00000000000b'::uuid);
  INSERT INTO purchase_items
    (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
     line_total_fils)
  VALUES ('a0200000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000001'::uuid, 1, 12000, 0.6, 7200);
  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(),
      jsonb_set(a0_guard(), '{pending_purchases}', '[]'::jsonb),
      'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err LIKE '%COUNT_PREVIEW_STALE%',
    'a delivery recorded while the page was open is caught');

  -- 4d. that same receipt re-dated — the shelf never moves, so nothing but the
  --     receipt dates can catch it
  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(),
      jsonb_set(a0_guard(), '{pending_purchases}',
        jsonb_build_array('a0200000-0000-4000-8000-000000000001:2026-11-28')),
      'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err LIKE '%COUNT_PREVIEW_STALE%',
    'a receipt re-dated while the page was open is caught');

  -- 4f. a LANDED receipt re-TIMED (20260820). `effective_at` decides whether a
  --     delivery dated on the count's own day was on the shelf it measured, so
  --     editing it unwinds a quantity out of the expected position with every
  --     stock figure untouched — the same blind spot as a re-dated receipt, and
  --     caught by the same term now that it carries the time.
  --
  --     This is also the first case to put a row in the receipt term at all:
  --     the fixtures above have no purchase-sourced history, so both sides were
  --     an empty array and the comparison never actually ran.
  PERFORM a0_reset();
  INSERT INTO purchases
    (id, purchased_on, is_paid, total_fils, status, created_by, effective_at)
  VALUES ('a0200000-0000-4000-8000-000000000002'::uuid, '2026-12-01', true,
          7200, 'approved', 'a0000000-0000-4000-8000-00000000000b'::uuid,
          '2026-12-01T06:00:00Z')
  ON CONFLICT (id) DO UPDATE
    SET status = 'approved', effective_at = '2026-12-01T06:00:00Z';
  -- A landed movement attributed to that purchase, so it joins the receipt term.
  PERFORM public.apply_stock_delta(
    'a0100000-0000-4000-8000-000000000001'::uuid,
    12000, 7200, 'purchase', 'a0200000-0000-4000-8000-000000000002'::uuid,
    '2026-12-01', 0.6, NULL, false);

  -- The guard is captured with the receipt timed at 06:00 (before the count)...
  v_guard := a0_guard();
  -- ...and then the owner corrects it to the evening, after the count.
  UPDATE purchases SET effective_at = '2026-12-01T19:00:00Z'
   WHERE id = 'a0200000-0000-4000-8000-000000000002'::uuid;

  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(), v_guard, 'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err LIKE '%COUNT_PREVIEW_STALE%',
    'a receipt re-timed while the page was open is caught (' ||
    coalesce(v_err, 'NO ERROR') || ')');

  -- And the term is genuinely populated, which is what makes the case above
  -- the guard FIRING rather than two empty arrays agreeing. Asserting the
  -- shape here rather than driving a second approval keeps this case about the
  -- receipt term: adding the landed movement moved the shelf by 12,000, so a
  -- second approval would now be refused by the per-line qty_before guard
  -- first, and would prove nothing about the time.
  PERFORM ok(
    jsonb_array_length(a0_guard()->'receipt_dates') = 1,
    'the receipt term carries the landed receipt (' ||
    (a0_guard()->'receipt_dates')::text || ')');
  PERFORM ok(
    (a0_guard()->'receipt_dates')::text LIKE
      '%a0200000-0000-4000-8000-000000000002:2026-12-01:1796151600000%',
    'spelled id:purchased_on:epoch-millis');

  -- 4e. waste awaiting approval appeared
  PERFORM a0_reset();
  INSERT INTO waste_logs
    (id, inventory_item_id, base_qty, value_fils, reason, occurred_at,
     effective_on, status, created_by)
  VALUES ('a0500000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000001'::uuid, 500, 250, 'expired',
          '2026-12-01T10:00:00Z', '2026-12-01', 'needs_review',
          'a0000000-0000-4000-8000-00000000000b'::uuid)
  ON CONFLICT (id) DO UPDATE SET status = 'needs_review';
  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      a0_plan(),
      jsonb_set(a0_guard(), '{pending_waste}', '[]'::jsonb),
      'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err LIKE '%COUNT_PREVIEW_STALE%',
    'waste recorded while the page was open is caught');
  DELETE FROM waste_logs WHERE id = 'a0500000-0000-4000-8000-000000000001'::uuid;

  -- 4f. the matching guard still goes through, so the check is not simply
  --     refusing everything
  PERFORM a0_reset();
  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);
  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_status = 'approved',
    'and an unchanged position approves normally');
END $t$;

-- ===========================================================================
-- 5. Reverting is one transaction too, and it is exact.
-- ===========================================================================
DO $t$
DECLARE v_qty numeric; v_val bigint; v_use int; v_hist int;
BEGIN
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);
  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);

  -- A POS sale lands after approval: reverting must put the count back without
  -- touching the sale.
  PERFORM public.apply_stock_delta(
    'a0100000-0000-4000-8000-000000000001'::uuid, -2000, -1000,
    'pos_import', NULL, '2026-12-03', NULL, NULL, false);

  PERFORM public.revert_count_stock('a0300000-0000-4000-8000-000000000001'::uuid);

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  -- 10000 - 1000 (count) - 2000 (sale) + 1000 (revert) = 8000
  PERFORM ok(v_qty = 8000 AND v_val = 4000,
    'the count came off and the sale survived (' || v_qty || '/' || v_val || ')');

  SELECT count(*) INTO v_use FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_use = 0, 'its usage rows are gone, so the reports drop it');

  SELECT count(*) INTO v_hist FROM inventory_cost_history
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_hist = 4,
    'and the cost history keeps all four rows — a chain is appended to, '
    'never edited (' || v_hist || ')');

  SELECT sum(qty_delta) INTO v_qty FROM inventory_cost_history
   WHERE inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = (SELECT stock_base_qty FROM inventory_items
                       WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid),
    'the ledger explains the shelf after a revert as well');
END $t$;

-- ===========================================================================
-- 6. RLS. The appliers run as the caller, so a worker cannot drive them.
-- ===========================================================================
DO $t$
DECLARE v_err text; v_status review_status;
BEGIN
  PERFORM a0_reset();

  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000b', true);
  BEGIN
    PERFORM public.apply_count_approval(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000b'::uuid,
      a0_plan(), NULL, 'needs_review', 'approved', '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  EXECUTE 'reset role';

  -- A worker reads no cost history, so the count row it needs is invisible and
  -- the call cannot find the count to approve. Either way it does not approve.
  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_status = 'needs_review',
    'a worker cannot approve a count through the applier'
    || coalesce(' (refused: ' || left(v_err, 40) || ')', ''));
END $t$;

-- ===========================================================================
-- 7. A pending delivery changed AFTER the count that counted it.
--
--    This is the one case in this area that is NOT made safe by the work
--    above, and it is asserted here so it cannot be forgotten.
--
--    An approved count's variance is measured against a position that folds in
--    receipts still awaiting approval — that is the fix for the owner's milk
--    case, and it is right: the goods were on the shelf and were counted.
--    Approving that receipt later therefore lands on the counted figure
--    exactly (case 7a). But REJECTING it, or editing its quantity or date,
--    changes an input the count was already measured against, and nothing
--    re-runs the count. The books are then out by the whole delivery (7b).
--
--    The remedy is the one the owner already has: re-run the count with the
--    same counted numbers, which `editCount` does — revert, then re-apply a
--    plan recomputed from the position as it now stands (7c). What is missing
--    is being TOLD that it is needed, which is a product decision and not
--    something this file can assert.
-- ===========================================================================
DO $t$
DECLARE v_qty numeric; v_out numeric;
BEGIN
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);

  -- 12 L recorded as delivered on the count's own day, not yet approved.
  INSERT INTO purchases
    (id, purchased_on, is_paid, total_fils, status, created_by)
  VALUES ('a0200000-0000-4000-8000-000000000001'::uuid, '2026-12-01', false,
          7200, 'needs_review', 'a0000000-0000-4000-8000-00000000000b'::uuid);
  INSERT INTO purchase_items
    (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
     line_total_fils)
  VALUES ('a0200000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000001'::uuid, 1, 12000, 0.6, 7200);

  -- The worker counted 21 L: the 10 on the books plus the 12 delivered, less
  -- one litre genuinely missing. Expected is 22 000, so the plan books -1000.
  UPDATE inventory_count_items SET counted_base_qty = 21000
   WHERE id = 'a0400000-0000-4000-8000-000000000001'::uuid;

  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    jsonb_build_array(jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000001',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000001',
      'value_fils', -500, 'writes_stock', true,
      'qty_delta', -1000, 'value_delta', -500,
      'unit_cost_fils', 0.5, 'occurred_on', '2026-12-01',
      'qty_before', 10000, 'value_before', 5000,
      'usage', jsonb_build_object(
        'qty_base', 1000, 'cogs_fils', 500, 'usage_class', 'shrinkage'))),
    NULL, 'needs_review', 'approved', '[]'::jsonb);

  -- 7a. Approved afterwards: the books land on what was counted. This is the
  --     guarantee the whole fix exists for, and it holds.
  PERFORM public.apply_stock_delta(
    'a0100000-0000-4000-8000-000000000001'::uuid, 12000, 7200,
    'purchase', 'a0200000-0000-4000-8000-000000000001'::uuid,
    '2026-12-01', 0.6, NULL, true);
  UPDATE purchases SET status = 'approved', received_on = '2026-12-01'
   WHERE id = 'a0200000-0000-4000-8000-000000000001'::uuid;

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 21000,
    'a delivery APPROVED after the count lands on the counted figure ('
    || v_qty || ')');

  -- 7b. Rejected instead: nothing re-runs the count, so its variance was
  --     measured against goods that never arrived.
  PERFORM a0_reset();
  INSERT INTO purchases
    (id, purchased_on, is_paid, total_fils, status, created_by)
  VALUES ('a0200000-0000-4000-8000-000000000001'::uuid, '2026-12-01', false,
          7200, 'needs_review', 'a0000000-0000-4000-8000-00000000000b'::uuid);
  INSERT INTO purchase_items
    (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
     line_total_fils)
  VALUES ('a0200000-0000-4000-8000-000000000001'::uuid,
          'a0100000-0000-4000-8000-000000000001'::uuid, 1, 12000, 0.6, 7200);
  UPDATE inventory_count_items SET counted_base_qty = 21000
   WHERE id = 'a0400000-0000-4000-8000-000000000001'::uuid;

  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    jsonb_build_array(jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000001',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000001',
      'value_fils', -500, 'writes_stock', true,
      'qty_delta', -1000, 'value_delta', -500,
      'unit_cost_fils', 0.5, 'occurred_on', '2026-12-01',
      'qty_before', 10000, 'value_before', 5000,
      'usage', jsonb_build_object(
        'qty_base', 1000, 'cogs_fils', 500, 'usage_class', 'shrinkage'))),
    NULL, 'needs_review', 'approved', '[]'::jsonb);

  UPDATE purchases SET status = 'voided'
   WHERE id = 'a0200000-0000-4000-8000-000000000001'::uuid;

  SELECT 21000 - stock_base_qty INTO v_out FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_out = 12000,
    'a delivery REJECTED after the count leaves the books out by the whole '
    'delivery (' || v_out || ' ml) — the count needs re-running, and nothing '
    'says so');

  -- 7c. The remedy, and it is exact: revert, then re-apply a plan recomputed
  --     now that the delivery is gone (expected 10 000, so 21 000 counted is
  --     an 11 000 ml overage).
  PERFORM public.revert_count_stock('a0300000-0000-4000-8000-000000000001'::uuid);
  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    jsonb_build_array(jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000001',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000001',
      'value_fils', 5500, 'writes_stock', true,
      'qty_delta', 11000, 'value_delta', 5500,
      'unit_cost_fils', 0.5, 'occurred_on', '2026-12-01',
      'qty_before', 10000, 'value_before', 5000,
      'usage', jsonb_build_object(
        'qty_base', -11000, 'cogs_fils', -5500, 'usage_class', 'overage'))),
    NULL, 'approved', 'approved', '[]'::jsonb);

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 21000,
    're-running the count recovers the counted figure exactly (' || v_qty || ')');

  SELECT sum(qty_delta) INTO v_qty FROM inventory_cost_history
   WHERE inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = (SELECT stock_base_qty FROM inventory_items
                       WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid),
    'and the ledger explains the shelf again');
END $t$;

-- ===========================================================================
-- 8. CORRECTING an approved count is ALSO one transaction (apply_count_edit).
--
--    The correction has two halves that must not come apart: take the old
--    stock effect off, then put the corrected one on. These used to be two
--    round trips, so a failure between them left a count still marked approved
--    with its stock reverted and its ledger rows gone — the shelf short by the
--    whole original variance, and nothing on the count to say so.
--
--    The plan is computed in the service BEFORE the revert happens, against
--    the position the revert will leave. Each line carries that position as
--    qty_before/value_before, and the applier checks it against the locked row
--    after reverting — so the prediction is verified, not trusted.
-- ===========================================================================

-- The line SET a correction replaces the old one with: the owner recounted the
-- milk at 9.5 L and left the cups alone.
CREATE OR REPLACE FUNCTION a0_edit_lines() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    jsonb_build_object(
      'id', 'a0400000-0000-4000-8000-000000000001',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000001',
      'expected_base_qty', 10000, 'counted_base_qty', 9500,
      'variance_base_qty', -500),
    jsonb_build_object(
      'id', 'a0400000-0000-4000-8000-000000000002',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000002',
      'expected_base_qty', 100, 'counted_base_qty', 90,
      'variance_base_qty', -10)
  );
$$;

-- The plan for it, measured against the POST-revert shelf (10000/5000 and
-- 100/2000) — which is where the revert in the same transaction will put it.
CREATE OR REPLACE FUNCTION a0_edit_plan() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000001',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000001',
      'value_fils', -250, 'writes_stock', true,
      'qty_delta', -500, 'value_delta', -250,
      'unit_cost_fils', 0.5, 'occurred_on', '2026-12-01',
      'qty_before', 10000, 'value_before', 5000,
      'usage', jsonb_build_object(
        'qty_base', 500, 'cogs_fils', 250, 'usage_class', 'shrinkage')),
    jsonb_build_object(
      'line_id', 'a0400000-0000-4000-8000-000000000002',
      'inventory_item_id', 'a0100000-0000-4000-8000-000000000002',
      'value_fils', -200, 'writes_stock', true,
      'qty_delta', -10, 'value_delta', -200,
      'unit_cost_fils', 20, 'occurred_on', '2026-12-01',
      'qty_before', 100, 'value_before', 2000,
      'usage', jsonb_build_object(
        'qty_base', 10, 'cogs_fils', 200, 'usage_class', 'shrinkage'))
  );
$$;

-- An approved count, reconciled, ready to be corrected.
CREATE OR REPLACE FUNCTION a0_approved() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM a0_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'a0000000-0000-4000-8000-00000000000a', true);
  PERFORM public.apply_count_approval(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    a0_plan(), a0_guard(), 'needs_review', 'approved', '[]'::jsonb);
END $$;

-- 8a. The correction lands on the recounted figure, through the revert.
DO $t$
DECLARE
  v_qty numeric; v_val bigint; v_use int; v_hist int; v_notes text;
BEGIN
  PERFORM a0_approved();

  -- Where the first approval left it: 9 L of milk, 90 cups.
  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9000, 'starting from the approved count (' || v_qty || ')');

  PERFORM public.apply_count_edit(
    'a0300000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-00000000000a'::uuid,
    'recounted the milk', '2026-12-01', false, NULL,
    a0_edit_lines(), a0_edit_plan(), NULL,
    'approved', 'approved', true, '[]'::jsonb);

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9500 AND v_val = 4750,
    'the shelf holds the CORRECTED count, not the first one plus the second ('
    || v_qty || '/' || v_val || ')');

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000002'::uuid;
  PERFORM ok(v_qty = 90 AND v_val = 1800,
    'a line the owner did not change comes back to the same place ('
    || v_qty || '/' || v_val || ')');

  -- One usage row per item: the originals were deleted by the revert and the
  -- corrected ones written. Two rows, not four.
  SELECT count(*) INTO v_use FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_use = 2,
    'the loss is reported once, at the corrected size (' || v_use || ' rows)');

  SELECT cogs_fils INTO v_val FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid
     AND inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_val = 250, 'and costed at the corrected value (' || v_val || ')');

  -- Cost history is append-only: original, reversal, corrected. All three stay.
  SELECT count(*) INTO v_hist FROM inventory_cost_history
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid
     AND inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_hist = 3,
    'the correction is a trail, not an erasure (' || v_hist || ' rows)');

  SELECT sum(qty_delta) INTO v_qty FROM inventory_cost_history
   WHERE inventory_item_id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9500, 'and it still explains the shelf (' || v_qty || ')');

  SELECT notes INTO v_notes FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_notes = 'recounted the milk', 'the header moved with it');
END $t$;

-- 8b. A correction that fails part-way leaves EVERYTHING as it was.
--
--     This is the case the two-transaction version could not survive. The
--     second plan line carries an impossible usage_class, so it fails after
--     the revert has run, after the header and line set have been replaced,
--     and after the first line has written the shelf. The line set in the call
--     also drops the cups line, so a partial apply would be visible twice
--     over: in the shelf and in the count's own lines.
DO $t$
DECLARE
  v_qty numeric; v_val bigint; v_lines int; v_use int; v_counted numeric;
  v_status review_status; v_notes text; v_err text; v_bad jsonb;
BEGIN
  PERFORM a0_approved();

  v_bad := jsonb_set(a0_edit_plan(), '{1,usage,usage_class}',
                     '"not_a_class"'::jsonb);

  BEGIN
    PERFORM public.apply_count_edit(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      'half-applied', '2026-10-01', false, NULL,
      jsonb_build_array(a0_edit_lines() -> 0), v_bad, NULL,
      'approved', 'approved', true, '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;

  PERFORM ok(v_err IS NOT NULL, 'the bad plan line failed the correction');

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9000 AND v_val = 4500,
    'the shelf is where the approved count left it — the revert was rolled '
    || 'back too (' || v_qty || '/' || v_val || ')');

  SELECT count(*) INTO v_use FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_use = 2, 'the count still reports its loss (' || v_use || ' rows)');

  SELECT count(*) INTO v_lines FROM inventory_count_items
   WHERE count_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_lines = 2,
    'the dropped line is still on the count (' || v_lines || ' lines)');

  SELECT counted_base_qty INTO v_counted FROM inventory_count_items
   WHERE id = 'a0400000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_counted = 9000,
    'with the number the worker actually submitted (' || v_counted || ')');

  SELECT status, notes, effective_on::text INTO v_status, v_notes, v_err
    FROM inventory_counts
   WHERE id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_status = 'approved' AND v_notes IS NULL
             AND v_err = '2026-12-01',
    'and the header never moved, so the owner can simply try again');
END $t$;

-- 8c. The status gate guards the correction as well as the approval: a count
--     someone else has already voided is not quietly re-approved.
DO $t$
DECLARE v_err text; v_qty numeric;
BEGIN
  PERFORM a0_approved();

  BEGIN
    PERFORM public.apply_count_edit(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      NULL, '2026-12-01', false, NULL,
      a0_edit_lines(), a0_edit_plan(), NULL,
      -- The service sends this for a count it read as still pending.
      'needs_review', NULL, false, '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;

  PERFORM ok(v_err LIKE 'COUNT_NOT_PENDING%',
    'correcting a count whose status has moved is refused (' || v_err || ')');

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9000, 'and nothing was reverted on the way out');
END $t$;

-- 8d. The staleness guard runs BEFORE the revert. A correction computed
--     against a shelf that has since moved must not take the old effect off
--     and then put a figure on that nobody has seen.
DO $t$
DECLARE v_stale jsonb; v_err text; v_qty numeric; v_use int;
BEGIN
  PERFORM a0_approved();

  v_stale := a0_guard();

  -- A POS import lands between the owner opening the correction and saving it.
  PERFORM public.apply_stock_delta(
    'a0100000-0000-4000-8000-000000000001'::uuid,
    -200, -100, 'pos_import', NULL, '2026-12-02', 0.5, 'sold', false);

  BEGIN
    PERFORM public.apply_count_edit(
      'a0300000-0000-4000-8000-000000000001'::uuid,
      'a0000000-0000-4000-8000-00000000000a'::uuid,
      NULL, '2026-12-01', false, NULL,
      a0_edit_lines(), a0_edit_plan(), v_stale,
      'approved', 'approved', true, '[]'::jsonb);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;

  PERFORM ok(v_err LIKE 'COUNT_PREVIEW_STALE%',
    'the correction is refused as stale (' || v_err || ')');

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'a0100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 8800,
    'the sale stands and the count''s effect was NOT taken off (' || v_qty || ')');

  SELECT count(*) INTO v_use FROM inventory_usage
   WHERE source_type = 'count'
     AND source_id = 'a0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_use = 2, 'its ledger rows are intact (' || v_use || ' rows)');
END $t$;

\echo 'count_approval.sql: all cases passed'
