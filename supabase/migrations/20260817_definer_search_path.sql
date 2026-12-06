-- ============================================================================
-- Rush OS — Close a privilege-escalation vector in the RLS predicates
--
-- `is_owner()` and `is_pos_manager()` are the functions every RLS policy in
-- this application is written in terms of. Both are SECURITY DEFINER with
--
--     SET search_path TO 'public'
--
-- and that is not safe. Postgres searches the TEMPORARY schema first unless
-- `pg_temp` is named explicitly in search_path — before pg_catalog, before
-- everything. `is_owner()` reads `profiles`, an unqualified relation name. So a
-- caller who can create a temporary table can hand the function a different
-- `profiles` and be told they are the owner.
--
-- Demonstrated on a seeded staging database, as a signed-in worker:
--
--     SET ROLE authenticated;                       -- worker's JWT claim set
--     SELECT count(*) FROM settlements;             -- 0
--     CREATE TEMP TABLE profiles (id uuid, role text);
--     INSERT INTO profiles VALUES (auth.uid(), 'owner');
--     SELECT is_owner();                            -- true
--     SELECT count(*) FROM settlements;             -- 804
--     SELECT count(*) FROM expenses;                -- 40
--     SELECT count(*) FROM cash_movements;          -- 528
--
-- Three lines of SQL and the whole financial surface opens: settlements,
-- expenses, the cash ledger. CLAUDE.md puts permission enforcement in the
-- database precisely so that hiding a page in the UI is not the control, and
-- this undoes that for every table at once.
--
-- HOW REACHABLE IS IT, HONESTLY
-- Not through the app as it stands. A worker holds a JWT, talks to PostgREST,
-- and PostgREST does not execute DDL — there is no way to create a temp table
-- over that surface. It is reachable by anything that can run SQL as
-- `authenticated`: a direct database connection, a future RPC that creates a
-- temp table for its own working set, or any SQL-over-HTTP path added later.
-- `authenticated` does hold the TEMPORARY privilege on the database (checked).
--
-- So this is a latent vector rather than an open door. It is also the same
-- defect that was found and fixed in `covering_restatement` during the
-- pre-deployment review — and fixing it there while leaving it in the two
-- functions that gate every policy in the application would make no sense.
--
-- THE FIX
-- Name `pg_temp` LAST. Listed explicitly it goes where it is written, so it
-- sits after `public` and can shadow nothing. Omitting it is what puts it
-- first; this is the one case where writing more makes the search path
-- narrower.
--
-- `handle_new_user` and `promote_first_user` get the same treatment. They run
-- as triggers on sign-up and write to `profiles`, so a shadowed `profiles`
-- there would mean a new account's role landing in a temp table and the real
-- row never being written.
--
-- Defence in depth, which a migration cannot portably do because it needs the
-- database name: the owner may also run, in the Supabase SQL editor,
--     REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;
-- That removes the capability rather than the shadowing. It is not required
-- once the functions name pg_temp, and it can break an extension that uses
-- temp tables, so it is a choice and not part of this migration.
-- ============================================================================

ALTER FUNCTION public.is_owner()         SET search_path = public, pg_temp;
ALTER FUNCTION public.is_pos_manager()   SET search_path = public, pg_temp;
ALTER FUNCTION public.handle_new_user()  SET search_path = public, pg_temp;
ALTER FUNCTION public.promote_first_user() SET search_path = public, pg_temp;

-- A guard, so this cannot regress unnoticed. Any SECURITY DEFINER function in
-- `public` whose search_path does not name pg_temp fails the migration — which
-- means a future definer function written the unsafe way cannot be deployed.
DO $guard$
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
      'These SECURITY DEFINER functions do not name pg_temp in search_path, so '
      'a temporary table can shadow the relations they read: %. Add '
      '"SET search_path = public, pg_temp".', v_bad;
  END IF;
END $guard$;
