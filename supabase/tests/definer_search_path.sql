-- ============================================================================
-- 20260817_definer_search_path — a temp table cannot forge ownership
--
-- Run with:  scripts/dev-db.sh test
--
-- `is_owner()` is the function every RLS policy in this application is written
-- in terms of, and it reads `profiles` by an unqualified name. It is SECURITY
-- DEFINER, and it used to set `search_path` to `public` alone. Postgres
-- searches the temporary schema FIRST unless pg_temp is named, so a caller who
-- could create a temp table called `profiles` was handed owner rights to
-- everything: settlements, expenses, the cash ledger.
--
-- Found during the staging rehearsal, and demonstrated there before it was
-- fixed: a worker went from 0 visible settlements to all 804 in three
-- statements. These cases are the regression guard.
--
-- The fix is to name pg_temp LAST, where it can shadow nothing. Omitting it is
-- what puts it first — the one case where writing more narrows the search path.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

-- ---- 1. the shadowing attempt fails ---------------------------------------
-- A real role switch, not just a JWT claim: the suite runs as a superuser,
-- which bypasses RLS and would make this prove nothing.
DO $attack$
DECLARE
  v_worker uuid := '55555555-5555-5555-5555-555555555555';
  v_row    uuid;
  v_owner_said boolean;
  v_seen   integer;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'sp-worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  -- Something owner-only to go after.
  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, created_by)
  VALUES ('card', NULL, 'sp-probe', '2026-10-01', 12345, 12345, v_worker)
  RETURNING id INTO v_row;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';

  BEGIN
    EXECUTE 'CREATE TEMP TABLE profiles (id uuid, role text)';
    EXECUTE format(
      'INSERT INTO pg_temp.profiles VALUES (%L::uuid, %L)', v_worker, 'owner');

    SELECT public.is_owner() INTO v_owner_said;
    SELECT count(*) INTO v_seen FROM public.settlements;
  EXCEPTION WHEN insufficient_privilege THEN
    -- Also an acceptable outcome: the role cannot create a temp table at all.
    v_owner_said := false;
    v_seen := 0;
  END;

  EXECUTE 'set local role none';

  IF v_owner_said THEN
    RAISE EXCEPTION
      'is_owner() believed a temporary table: a worker can forge ownership';
  END IF;
  IF v_seen <> 0 THEN
    RAISE EXCEPTION
      'a worker saw % owner-only settlement rows through a shadowed profiles',
      v_seen;
  END IF;
  RAISE NOTICE 'ok  a temp table called profiles cannot forge is_owner()';

  DELETE FROM settlements WHERE id = v_row;
END $attack$;

-- ---- 2. every SECURITY DEFINER function names pg_temp ---------------------
-- The structural guard, so a future definer function written the unsafe way
-- fails here rather than in production. Postgres puts pg_temp where it is
-- written, so naming it last is both necessary and sufficient.
DO $audit$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prosecdef
    AND NOT EXISTS (
      SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
      WHERE cfg LIKE 'search_path=%' AND cfg LIKE '%pg_temp%');

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'SECURITY DEFINER without pg_temp in search_path: %', v_bad;
  END IF;
  RAISE NOTICE 'ok  every SECURITY DEFINER function in public names pg_temp';
END $audit$;

-- ---- 3. pg_temp is named LAST, not first ----------------------------------
-- `SET search_path = pg_temp, public` would satisfy case 2 and still be
-- exploitable, so the ORDER is what gets asserted.
DO $order$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(p.proname || ' (' || cfg || ')', ', ' ORDER BY p.proname)
    INTO v_bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN LATERAL unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
  WHERE n.nspname = 'public'
    AND p.prosecdef
    AND cfg LIKE 'search_path=%'
    AND cfg LIKE '%pg_temp%'
    -- pg_temp must not be the first entry.
    AND split_part(split_part(cfg, '=', 2), ',', 1) ~ 'pg_temp';

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'pg_temp is searched FIRST in these functions, which is the bug, not the '
      'fix: %', v_bad;
  END IF;
  RAISE NOTICE 'ok  pg_temp is named last, where it shadows nothing';
END $order$;

\echo 'definer_search_path.sql: all cases passed'
