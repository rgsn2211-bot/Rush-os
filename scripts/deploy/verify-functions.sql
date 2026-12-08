-- Migration 20260819: the five appliers must all exist AND all be callable by
-- `authenticated`. Every `callable` must read t.
--
-- Helpers included on purpose. apply_count_approval and apply_count_edit are
-- NOT SECURITY DEFINER, which keeps RLS as the control but means Postgres
-- checks EXECUTE on each nested call against the CALLER. A single f here means
-- every count approval fails with "permission denied for function".
\pset tuples_only on
\pset format unaligned
\pset fieldsep ' = '
SELECT p.proname,
       has_function_privilege('authenticated', p.oid, 'EXECUTE')
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.proname IN ('apply_count_approval', 'apply_count_edit',
                     'revert_count_stock', 'check_count_guard',
                     'apply_count_plan_lines')
 ORDER BY p.proname;

-- Expect exactly 5. Fewer means the migration did not fully apply.
SELECT 'appliers_found', count(*)
  FROM pg_proc
 WHERE pronamespace = 'public'::regnamespace
   AND proname IN ('apply_count_approval', 'apply_count_edit',
                   'revert_count_stock', 'check_count_guard',
                   'apply_count_plan_lines');

-- Expect 20260819. Confirms the ledger row was recorded, so a later
-- `supabase db push` does not try to apply it again. Dynamic, because the
-- supabase_migrations schema exists only on a Supabase database and a direct
-- reference would abort this file under ON_ERROR_STOP on any other cluster.
DO $led$
DECLARE v text;
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE NOTICE 'ledger_head = (no migration ledger in this database)';
  ELSE
    EXECUTE 'SELECT max(version) FROM supabase_migrations.schema_migrations'
       INTO v;
    RAISE NOTICE 'ledger_head = %', v;
  END IF;
END $led$;

-- The whole-schema form of the same trap: any caller-rights function a session
-- can call that in turn calls one it cannot. Expect 0.
SELECT 'unreachable_nested_calls', count(*) FROM (
  WITH f AS (
    SELECT p.oid, p.proname, p.prosrc, p.prosecdef,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS callable
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
  )
  SELECT 1 FROM f caller
    JOIN f callee ON caller.oid <> callee.oid
                 AND caller.prosrc ~ ('public\.' || callee.proname || '\s*\(')
   WHERE caller.callable AND NOT caller.prosecdef AND NOT callee.callable
) s;
