-- ============================================================================
-- The atomic appliers are callable by the role that actually calls them
--
-- Run with:  scripts/dev-db.sh test
--
-- Every applier in this schema — apply_count_approval, apply_count_edit,
-- revert_count_stock, update_purchase_with_effects, approve_daily_closing — is
-- a plain function, NOT SECURITY DEFINER, so RLS still applies to the caller
-- and is the control. The cost of that choice is a trap: Postgres checks
-- EXECUTE on each NESTED call against the CALLER too, not against the
-- enclosing function. An entry point granted to `authenticated` that calls a
-- helper `authenticated` cannot execute therefore fails at run time with
-- `permission denied for function ...` — every time, for every caller, with
-- nothing in the schema shape to show it.
--
-- Nothing else here could catch that. The service tests stub the database, so
-- there is no engine to refuse anything; the other files in this directory run
-- as the cluster superuser, which bypasses both EXECUTE checks and RLS; and the
-- staging rehearsal asserts that functions exist, not that they can be called.
--
-- So this file runs the appliers as `authenticated` with a real owner's JWT
-- claim, which is exactly how PostgREST invokes them in production, and then
-- checks the other half: that a worker holding the same EXECUTE privilege
-- still cannot move stock through them, because RLS and not the grant is what
-- stops them.
--
-- Shares one database with the other files, so everything is namespaced e0..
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

-- ---------------------------------------------------------------------------
-- Fixtures: an owner, a worker, one item at 100 pc / 2.000 BHD, and a pending
-- count of 90 against it.
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('e0000000-0000-4000-8000-00000000000a'::uuid, 'priv-owner@example.test'),
  ('e0000000-0000-4000-8000-00000000000b'::uuid, 'priv-worker@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
  WHERE id = 'e0000000-0000-4000-8000-00000000000a'::uuid;
UPDATE profiles SET role = 'worker'
  WHERE id = 'e0000000-0000-4000-8000-00000000000b'::uuid;

INSERT INTO inventory_items
  (id, name, category, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, min_base_qty, status)
VALUES ('e0100000-0000-4000-8000-000000000001'::uuid, 'Privilege probe cups',
        'Other', 'pc', 'pc', 1, 'box', 100, 100, 2000, 10, 'approved')
ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION e0_reset() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM inventory_usage
   WHERE source_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_cost_history
   WHERE inventory_item_id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_count_items
   WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_counts
   WHERE id = 'e0300000-0000-4000-8000-000000000001'::uuid;

  UPDATE inventory_items
     SET stock_base_qty = 100, stock_value_fils = 2000,
         last_unit_cost_fils = 20
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;

  INSERT INTO inventory_cost_history
    (inventory_item_id, occurred_on, source_type, qty_delta, value_delta,
     qty_after, value_after, avg_after)
  VALUES ('e0100000-0000-4000-8000-000000000001'::uuid, '2026-11-01',
          'opening', 100, 2000, 100, 2000, 20);

  INSERT INTO inventory_counts
    (id, status, effective_on, created_by, counted_at)
  VALUES ('e0300000-0000-4000-8000-000000000001'::uuid, 'needs_review',
          '2026-12-01', 'e0000000-0000-4000-8000-00000000000b'::uuid,
          '2026-12-01T18:00:00Z');

  INSERT INTO inventory_count_items
    (id, count_id, inventory_item_id, expected_base_qty, counted_base_qty,
     variance_base_qty, value_fils)
  VALUES ('e0400000-0000-4000-8000-000000000001'::uuid,
          'e0300000-0000-4000-8000-000000000001'::uuid,
          'e0100000-0000-4000-8000-000000000001'::uuid, 100, 90, 0, 0);
END $$;

-- The plan the service computes for that count: 10 cups missing at 20 fils.
-- p_counted lets case 4 re-plan the same count at a different number.
CREATE OR REPLACE FUNCTION e0_plan(p_counted numeric DEFAULT 90)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'line_id', 'e0400000-0000-4000-8000-000000000001',
    'inventory_item_id', 'e0100000-0000-4000-8000-000000000001',
    'value_fils', (p_counted - 100) * 20, 'writes_stock', true,
    'qty_delta', p_counted - 100, 'value_delta', (p_counted - 100) * 20,
    'unit_cost_fils', 20, 'occurred_on', '2026-12-01',
    'qty_before', (SELECT stock_base_qty FROM inventory_items
                    WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid),
    'value_before', (SELECT stock_value_fils FROM inventory_items
                      WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid),
    'usage', jsonb_build_object(
      'qty_base', 100 - p_counted, 'cogs_fils', (100 - p_counted) * 20,
      'usage_class', 'shrinkage')));
$$;

CREATE OR REPLACE FUNCTION e0_guard() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'max_seq', (SELECT coalesce(max(seq), 0) FROM inventory_cost_history
                 WHERE inventory_item_id =
                   'e0100000-0000-4000-8000-000000000001'::uuid),
    'pending_purchases', '[]'::jsonb,
    'pending_waste', '[]'::jsonb,
    'receipt_dates', '[]'::jsonb);
$$;

CREATE OR REPLACE FUNCTION e0_line_set(p_counted numeric)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'id', 'e0400000-0000-4000-8000-000000000001',
    'inventory_item_id', 'e0100000-0000-4000-8000-000000000001',
    'expected_base_qty', 100, 'counted_base_qty', p_counted,
    'variance_base_qty', p_counted - 100));
$$;

-- ---------------------------------------------------------------------------
-- 1. The invariant, stated once over the whole schema rather than per
--    function: no caller-rights function that `authenticated` may execute
--    calls a public function that `authenticated` may not. This is the single
--    assertion that catches the whole class, including the next applier
--    somebody adds with a copy-pasted REVOKE.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_edges text;
BEGIN
  WITH f AS (
    SELECT p.oid, p.proname, p.prosrc, p.prosecdef,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS callable
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
  )
  SELECT string_agg(caller.proname || ' -> ' || callee.proname, ', ' ORDER BY 1)
    INTO v_edges
    FROM f caller
    JOIN f callee ON caller.oid <> callee.oid
                 AND caller.prosrc ~ ('public\.' || callee.proname || '\s*\(')
   WHERE caller.callable AND NOT caller.prosecdef AND NOT callee.callable;

  PERFORM ok(v_edges IS NULL,
    'every function a caller-rights entry point calls is callable by ' ||
    'authenticated' || coalesce(' (broken: ' || v_edges || ')', ''));
END $t$;

-- ---------------------------------------------------------------------------
-- 2. The entry points themselves, named explicitly. Case 1 would pass if a
--    grant were dropped from BOTH an entry point and its helper.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_fn text; v_missing text := '';
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'apply_count_approval(uuid,uuid,jsonb,jsonb,text,text,jsonb)',
    'apply_count_edit(uuid,uuid,text,date,boolean,timestamptz,jsonb,jsonb,jsonb,text,text,boolean,jsonb)',
    'revert_count_stock(uuid)',
    'check_count_guard(uuid[],jsonb)',
    'check_count_order_guard(uuid,jsonb)',
    'save_count_receipt_order(uuid,uuid,jsonb)',
    'apply_count_plan_lines(uuid,jsonb)',
    'apply_stock_delta(uuid,numeric,bigint,text,uuid,date,numeric,text,boolean)',
    'update_purchase_with_effects(uuid,uuid,date,boolean,text,date,date,bigint,jsonb,date,uuid,boolean,timestamptz)',
    'approve_daily_closing(uuid,bigint,bigint,bigint,jsonb,uuid)'
  ] LOOP
    IF NOT has_function_privilege('authenticated', 'public.' || v_fn, 'EXECUTE')
    THEN v_missing := v_missing || ' ' || v_fn; END IF;
  END LOOP;
  PERFORM ok(v_missing = '',
    'authenticated holds EXECUTE on every count/purchase applier' ||
    CASE WHEN v_missing = '' THEN '' ELSE ' (missing:' || v_missing || ')' END);
END $t$;

-- ---------------------------------------------------------------------------
-- 3. An owner approves a count the way PostgREST does it: role
--    `authenticated`, identity from the JWT claim. This is the case that
--    failed with `permission denied for function check_count_guard` before the
--    grants, and that no other test could have reached.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty numeric; v_val bigint; v_status text; v_usage int; v_err text;
BEGIN
  PERFORM e0_reset();
  BEGIN
    EXECUTE 'set local role authenticated';
    PERFORM set_config('request.jwt.claim.sub',
                       'e0000000-0000-4000-8000-00000000000a', true);
    PERFORM public.apply_count_approval(
      'e0300000-0000-4000-8000-000000000001'::uuid,
      'e0000000-0000-4000-8000-00000000000a'::uuid,
      e0_plan(90), e0_guard(), 'needs_review', 'approved', '[]'::jsonb);
    EXECUTE 'reset role';
  EXCEPTION WHEN others THEN
    v_err := SQLERRM; EXECUTE 'reset role';
  END;

  PERFORM ok(v_err IS NULL,
    'an owner approves a count as role authenticated' ||
    coalesce(' (raised: ' || v_err || ')', ''));

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  SELECT status::text INTO v_status FROM inventory_counts
   WHERE id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_usage FROM inventory_usage
   WHERE source_id = 'e0300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_qty = 90,  'the shelf went to 90 (was ' || v_qty || ')');
  PERFORM ok(v_val = 1800, '2.000 BHD went to 1.800 (was ' || v_val || ')');
  PERFORM ok(v_status = 'approved', 'the count reads approved');
  PERFORM ok(v_usage = 1, 'one usage row booked the shrinkage');
END $t$;

-- ---------------------------------------------------------------------------
-- 4. And corrects it afterwards, same role, same claim: apply_count_edit
--    reverts and re-applies inside one transaction, and that path calls three
--    nested functions rather than two.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty numeric; v_val bigint; v_status text; v_usage int;
        v_counted numeric; v_err text;
BEGIN
  BEGIN
    EXECUTE 'set local role authenticated';
    PERFORM set_config('request.jwt.claim.sub',
                       'e0000000-0000-4000-8000-00000000000a', true);
    -- The plan is computed against the position the revert will leave: the
    -- count's own 10 cups added back, i.e. the original 100.
    PERFORM public.apply_count_edit(
      'e0300000-0000-4000-8000-000000000001'::uuid,
      'e0000000-0000-4000-8000-00000000000a'::uuid,
      'corrected to 95', '2026-12-01'::date, false, NULL,
      e0_line_set(95),
      jsonb_build_array(jsonb_build_object(
        'line_id', 'e0400000-0000-4000-8000-000000000001',
        'inventory_item_id', 'e0100000-0000-4000-8000-000000000001',
        'value_fils', -100, 'writes_stock', true,
        'qty_delta', -5, 'value_delta', -100,
        'unit_cost_fils', 20, 'occurred_on', '2026-12-01',
        'qty_before', 100, 'value_before', 2000,
        'usage', jsonb_build_object(
          'qty_base', 5, 'cogs_fils', 100, 'usage_class', 'shrinkage'))),
      e0_guard(), 'approved', 'approved', true, '[]'::jsonb);
    EXECUTE 'reset role';
  EXCEPTION WHEN others THEN
    v_err := SQLERRM; EXECUTE 'reset role';
  END;

  PERFORM ok(v_err IS NULL,
    'the same owner corrects the approved count as role authenticated' ||
    coalesce(' (raised: ' || v_err || ')', ''));

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_val
    FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  SELECT counted_base_qty INTO v_counted FROM inventory_count_items
   WHERE id = 'e0400000-0000-4000-8000-000000000001'::uuid;
  SELECT status::text INTO v_status FROM inventory_counts
   WHERE id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_usage FROM inventory_usage
   WHERE source_id = 'e0300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_qty = 95, 'the shelf follows the correction to 95 (was '
                         || v_qty || ')');
  PERFORM ok(v_val = 1900, 'and its value to 1.900 (was ' || v_val || ')');
  PERFORM ok(v_counted = 95, 'the line reads 95');
  PERFORM ok(v_status = 'approved', 'the count is still approved');
  PERFORM ok(v_usage = 1,
    'exactly one usage row survives the revert and re-apply (found '
    || v_usage || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 5. The other half. A worker holds the same EXECUTE privilege — there is no
--    per-role grant separating them — so what stops them has to be RLS. Called
--    by a worker, apply_stock_delta's locked SELECT returns no row (no worker
--    policy on inventory_items), v_qty_before is null, and it returns having
--    done nothing.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty_before numeric; v_qty numeric; v_hist_before int; v_hist int;
        v_err text;
BEGIN
  PERFORM e0_reset();
  SELECT stock_base_qty INTO v_qty_before FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_hist_before FROM inventory_cost_history
   WHERE inventory_item_id = 'e0100000-0000-4000-8000-000000000001'::uuid;

  BEGIN
    EXECUTE 'set local role authenticated';
    PERFORM set_config('request.jwt.claim.sub',
                       'e0000000-0000-4000-8000-00000000000b', true);
    PERFORM public.apply_stock_delta(
      'e0100000-0000-4000-8000-000000000001'::uuid, -50, -1000,
      'pos_import', NULL, '2026-12-01', 20, 'worker probe', false);
    EXECUTE 'reset role';
  EXCEPTION WHEN others THEN
    v_err := SQLERRM; EXECUTE 'reset role';
  END;

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_hist FROM inventory_cost_history
   WHERE inventory_item_id = 'e0100000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_qty = v_qty_before,
    'a worker calling apply_stock_delta moves no stock (' || v_qty_before
    || ' -> ' || v_qty || ')');
  PERFORM ok(v_hist = v_hist_before,
    'and writes no cost-history row (' || v_hist_before || ' -> ' || v_hist
    || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 6. Same for the plan applier, which is the one that would do real damage:
--    it writes the shelf, the history row, the line value and the usage row.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty_before numeric; v_qty numeric; v_usage int; v_err text;
BEGIN
  SELECT stock_base_qty INTO v_qty_before FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;

  BEGIN
    EXECUTE 'set local role authenticated';
    PERFORM set_config('request.jwt.claim.sub',
                       'e0000000-0000-4000-8000-00000000000b', true);
    PERFORM public.apply_count_plan_lines(
      'e0300000-0000-4000-8000-000000000001'::uuid, e0_plan(10));
    EXECUTE 'reset role';
  EXCEPTION WHEN others THEN
    v_err := SQLERRM; EXECUTE 'reset role';
  END;

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_usage FROM inventory_usage
   WHERE source_id = 'e0300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_qty = v_qty_before,
    'a worker calling apply_count_plan_lines moves no stock (' || v_qty_before
    || ' -> ' || v_qty || ')');
  PERFORM ok(v_usage = 0,
    'and books no usage row (found ' || v_usage || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 7. And a worker cannot approve a count through the entry point either — the
--    status read is RLS-filtered, so it refuses before reaching a write.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty_before numeric; v_qty numeric; v_status text; v_err text;
BEGIN
  PERFORM e0_reset();
  SELECT stock_base_qty INTO v_qty_before FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;

  BEGIN
    EXECUTE 'set local role authenticated';
    PERFORM set_config('request.jwt.claim.sub',
                       'e0000000-0000-4000-8000-00000000000b', true);
    PERFORM public.apply_count_approval(
      'e0300000-0000-4000-8000-000000000001'::uuid,
      'e0000000-0000-4000-8000-00000000000b'::uuid,
      e0_plan(90), e0_guard(), 'needs_review', 'approved', '[]'::jsonb);
    EXECUTE 'reset role';
  EXCEPTION WHEN others THEN
    v_err := SQLERRM; EXECUTE 'reset role';
  END;

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'e0100000-0000-4000-8000-000000000001'::uuid;
  SELECT status::text INTO v_status FROM inventory_counts
   WHERE id = 'e0300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_err IS NOT NULL, 'a worker approving a count is refused'
    || coalesce(' (' || split_part(v_err, ':', 1) || ')', ''));
  PERFORM ok(v_qty = v_qty_before,
    'the shelf is untouched by the attempt (' || v_qty_before || ' -> '
    || v_qty || ')');
  PERFORM ok(v_status = 'needs_review', 'the count is still pending');
END $t$;

-- Leave the fixtures as the other files expect to find nothing of ours.
SELECT e0_reset();
DROP FUNCTION IF EXISTS e0_reset();
DROP FUNCTION IF EXISTS e0_plan(numeric);
DROP FUNCTION IF EXISTS e0_guard();
DROP FUNCTION IF EXISTS e0_line_set(numeric);
