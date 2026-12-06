-- ============================================================================
-- The worker views read past RLS by design. These cases hold the two controls
-- that make that safe: only a signed-in role can read them, and nobody can
-- write through them.
--
-- The write cases are the ones that matter. A view declared
-- `security_invoker = false` executes a write as its owner, so an UPDATE that
-- reaches the base table does so with RLS switched off — which is why the
-- grant, not the policy, is the control here, and why it is tested as a grant.
-- ============================================================================

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION ok(p_pass boolean, p_what text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_pass THEN RAISE NOTICE 'ok  %', p_what;
  ELSE RAISE EXCEPTION 'FAIL  %', p_what; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Fixtures: one item, one purchase with a line, one platform. Enough that a
-- read returning zero rows means "refused", not "nothing there".
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('d0000000-0000-4000-8000-00000000000a'::uuid, 'grants-owner@example.test'),
  ('d0000000-0000-4000-8000-00000000000b'::uuid, 'grants-worker@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
  WHERE id = 'd0000000-0000-4000-8000-00000000000a'::uuid;
UPDATE profiles SET role = 'worker'
  WHERE id = 'd0000000-0000-4000-8000-00000000000b'::uuid;

INSERT INTO inventory_items
  (id, name, category, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, min_base_qty, status)
VALUES ('d1000000-0000-4000-8000-000000000001'::uuid, 'Grant probe item',
        'Other', 'g', 'bag', 1000, 'case', 10, 5000, 50000, 100, 'approved')
ON CONFLICT (id) DO NOTHING;

INSERT INTO purchases
  (id, purchased_on, total_fils, status, is_paid, created_by)
VALUES ('d2000000-0000-4000-8000-000000000001'::uuid, '2026-07-01', 50000,
        'approved', true, 'd0000000-0000-4000-8000-00000000000a'::uuid)
ON CONFLICT (id) DO NOTHING;

INSERT INTO purchase_items
  (id, purchase_id, inventory_item_id, purchase_qty, base_qty,
   unit_cost_fils, line_total_fils)
VALUES ('d3000000-0000-4000-8000-000000000001'::uuid,
        'd2000000-0000-4000-8000-000000000001'::uuid,
        'd1000000-0000-4000-8000-000000000001'::uuid, 1, 10000, 5, 50000)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 1. The columns. The whole point of these views is that a cost cannot be
--    read through one, so assert the projection rather than trusting it.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_leaks text;
BEGIN
  SELECT string_agg(table_name || '.' || column_name, ', ' ORDER BY 1)
    INTO v_leaks
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name IN ('inventory_items_worker', 'purchases_worker',
                       'purchase_items_worker', 'delivery_platforms_worker')
    AND column_name ~ 'cost|price|fils|value|margin|profit|bps';
  PERFORM ok(v_leaks IS NULL,
    'no worker view exposes a cost column' ||
    COALESCE(' (found ' || v_leaks || ')', ''));
END $t$;

-- ---------------------------------------------------------------------------
-- 2. A signed-in worker can still read all four. The fix must not break the
--    pages that exist: this is the case that fails if the REVOKE overshoots.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_items int; v_purch int; v_lines int; v_plats int;
BEGIN
  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'd0000000-0000-4000-8000-00000000000b', true);
  SELECT count(*) INTO v_items FROM inventory_items_worker;
  SELECT count(*) INTO v_purch FROM purchases_worker;
  SELECT count(*) INTO v_lines FROM purchase_items_worker;
  SELECT count(*) INTO v_plats FROM delivery_platforms_worker;
  EXECUTE 'reset role';

  PERFORM ok(v_items > 0, 'a worker reads inventory_items_worker');
  PERFORM ok(v_purch > 0, 'a worker reads purchases_worker');
  PERFORM ok(v_lines > 0, 'a worker reads purchase_items_worker');
  PERFORM ok(v_plats > 0, 'a worker reads delivery_platforms_worker');
END $t$;

-- ---------------------------------------------------------------------------
-- 3. The same worker still cannot reach the base tables, so the cost columns
--    are out of reach rather than merely absent from a projection.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_items int; v_purch int;
BEGIN
  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'd0000000-0000-4000-8000-00000000000b', true);
  SELECT count(*) INTO v_items FROM inventory_items;
  SELECT count(*) INTO v_purch FROM purchases WHERE created_by <> auth.uid();
  EXECUTE 'reset role';

  PERFORM ok(v_items = 0,
    'a worker reads no row of inventory_items itself (got ' || v_items || ')');
  PERFORM ok(v_purch = 0,
    'a worker reads no other submitter''s purchases (got ' || v_purch || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 4. `anon` — nobody signed in — can read none of the four. This is the one
--    that fails on production today: the publishable key is in every
--    browser bundle, so `anon` is not a privileged position.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_n int; v_view text; v_leaked text := '';
BEGIN
  FOREACH v_view IN ARRAY ARRAY['inventory_items_worker', 'purchases_worker',
                                'purchase_items_worker',
                                'delivery_platforms_worker'] LOOP
    BEGIN
      EXECUTE 'set local role anon';
      EXECUTE format('SELECT count(*) FROM public.%I', v_view) INTO v_n;
      EXECUTE 'reset role';
      IF v_n > 0 THEN v_leaked := v_leaked || v_view || ' '; END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      EXECUTE 'reset role';   -- refused, which is the point
    END;
  END LOOP;
  PERFORM ok(v_leaked = '',
    'anon reads none of the worker views' ||
    CASE WHEN v_leaked = '' THEN '' ELSE ' (leaked: ' || v_leaked || ')' END);
END $t$;

-- ---------------------------------------------------------------------------
-- 5. No write through any of them, by anon or by a signed-in worker. Each
--    attempt must be refused outright; a refusal that reports "0 rows
--    updated" would not do, because the row is there to be hit.
--
--    Before the fix, `UPDATE inventory_items_worker SET stock_base_qty = 0`
--    as `anon` reported UPDATE 69 on the rehearsal database.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE
  v_role text; v_allowed text := '';
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    BEGIN
      EXECUTE format('set local role %I', v_role);
      PERFORM set_config('request.jwt.claim.sub',
                         'd0000000-0000-4000-8000-00000000000b', true);
      EXECUTE 'UPDATE public.inventory_items_worker SET stock_base_qty = 0
               WHERE id = ''d1000000-0000-4000-8000-000000000001''';
      EXECUTE 'reset role';
      v_allowed := v_allowed || v_role || ' could UPDATE; ';
    EXCEPTION WHEN insufficient_privilege THEN
      EXECUTE 'reset role';
    END;

    BEGIN
      EXECUTE format('set local role %I', v_role);
      EXECUTE 'DELETE FROM public.purchases_worker
               WHERE id = ''d2000000-0000-4000-8000-000000000001''';
      EXECUTE 'reset role';
      v_allowed := v_allowed || v_role || ' could DELETE; ';
    EXCEPTION WHEN insufficient_privilege THEN
      EXECUTE 'reset role';
    END;
  END LOOP;

  PERFORM ok(v_allowed = '',
    'no write through a worker view, as anon or as a worker' ||
    CASE WHEN v_allowed = '' THEN '' ELSE ' (' || v_allowed || ')' END);
END $t$;

-- ---------------------------------------------------------------------------
-- 6. The stock really is untouched. Case 5 asserts the refusals; this asserts
--    that nothing slipped through one of them.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty numeric; v_still boolean;
BEGIN
  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'd1000000-0000-4000-8000-000000000001'::uuid;
  SELECT EXISTS (SELECT 1 FROM purchases
                  WHERE id = 'd2000000-0000-4000-8000-000000000001'::uuid)
    INTO v_still;
  PERFORM ok(v_qty = 5000, 'the item''s stock survived every write attempt');
  PERFORM ok(v_still, 'the purchase survived every delete attempt');
END $t$;

-- ---------------------------------------------------------------------------
-- 7. The migration's guard. Grant `anon` a read back on one view and the
--    guard must refuse; then put it back and the guard must pass. A guard
--    that has never been seen to fire is not a guard.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_fired boolean := false;
BEGIN
  GRANT SELECT ON public.inventory_items_worker TO anon;
  BEGIN
    PERFORM 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'v'
       AND has_table_privilege('anon', c.oid, 'SELECT')
       AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                     WHERE option_name = 'security_invoker'), 'false') <> 'true';
    -- The guard's own predicate, run here: if it matches, the guard would fire.
    IF EXISTS (
      SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'v'
         AND has_table_privilege('anon', c.oid, 'SELECT')
         AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                       WHERE option_name = 'security_invoker'), 'false') <> 'true')
    THEN v_fired := true; END IF;
  END;
  REVOKE ALL ON public.inventory_items_worker FROM anon;

  PERFORM ok(v_fired,
    'the guard''s predicate matches an over-granted view (it can fire)');
  PERFORM ok(NOT EXISTS (
    SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('v','m')
       AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                     WHERE option_name = 'security_invoker'), 'false') <> 'true'
       AND (has_table_privilege('anon', c.oid, 'SELECT')
         OR has_table_privilege('anon', c.oid, 'UPDATE')
         OR has_table_privilege('authenticated', c.oid, 'UPDATE'))),
    'and finds nothing once the grants are back as the migration left them');
END $t$;

DELETE FROM purchase_items
 WHERE id = 'd3000000-0000-4000-8000-000000000001'::uuid;
DELETE FROM purchases
 WHERE id = 'd2000000-0000-4000-8000-000000000001'::uuid;
DELETE FROM inventory_items
 WHERE id = 'd1000000-0000-4000-8000-000000000001'::uuid;

\echo 'worker_view_grants.sql: all cases passed'
