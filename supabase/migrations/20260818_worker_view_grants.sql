-- ============================================================================
-- Rush OS — Take the worker views away from `anon`, and make them read-only
--
-- Four views exist so a worker can read operational data without ever reaching
-- a cost column:
--
--     inventory_items_worker      (no stock_value_fils, default_cost_fils, …)
--     purchases_worker            (no total_fils, unit_cost_fils, paid_method)
--     purchase_items_worker       (no unit_cost_fils, line_total_fils)
--     delivery_platforms_worker   (no commission_bps, fixed_fee_fils)
--
-- The design is right and the column lists are right — checked, none of the
-- four exposes a cost, price, margin or fils column. Each is declared
-- `WITH (security_invoker = false)` on purpose, so it reads as its owner and
-- therefore past the owner-only RLS on its base table. That is the mechanism
-- that lets a worker see inventory at all, since `inventory_items` has no
-- worker policy — deliberately, because RLS is row-level and a worker policy
-- on the base table would hand over the cost columns with the rows.
--
-- WHAT IS WRONG
-- Each migration that created one of these views ended with the correct
-- intent:
--
--     GRANT SELECT ON inventory_items_worker TO authenticated;
--
-- but a GRANT only ever adds. Supabase ships with
--
--     ALTER DEFAULT PRIVILEGES IN SCHEMA public
--       GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
--
-- so by the time that line ran, the view already held the full
-- INSERT/SELECT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER set for `anon` and
-- `authenticated` both. The explicit `GRANT SELECT` was a subset of what was
-- already there: it added nothing and, crucially, took nothing away.
--
-- Verified against production, read-only, in the catalog:
--
--     view                       security_invoker  anon  anon    anon
--                                                  SELECT UPDATE  DELETE
--     delivery_platforms_worker  false             t      t       t
--     inventory_items_worker     false             t      t       t
--     purchase_items_worker      false             t      t       t
--     purchases_worker           false             t      t       t
--
-- Two consequences, and the second is the serious one.
--
-- 1. READ WITHOUT SIGNING IN. `anon` is the role an unauthenticated caller
--    holds — a browser with nothing but the publishable key. On the rehearsal
--    database, as `anon`: 69 inventory items with their stock levels, 151
--    purchase headers, 228 purchase lines, 4 delivery platforms. No money, but
--    not nothing: supplier ids, what the shop stocks, how much of it there is.
--
-- 2. WRITE THAT BYPASSES RLS. All four are simple single-table or
--    single-join views with no aggregate, so Postgres makes them
--    auto-updatable; and because `security_invoker = false`, a write through
--    one executes with the view owner's rights, which is to say past RLS.
--    Demonstrated on the rehearsal database, as `anon`, inside a transaction
--    that was rolled back:
--
--        SET ROLE anon;
--        UPDATE inventory_items_worker SET stock_base_qty = 0;
--        -- UPDATE 69
--
--    Every item's stock to zero, from a role that has not logged in. The same
--    shape reaches `purchases` and `purchase_items` through their views.
--
-- HOW REACHABLE IS IT, HONESTLY
-- More reachable than the `is_owner()` defect fixed in `20260817`, which
-- needed the ability to run DDL. This one needs no DDL and no account: it is
-- an ordinary PostgREST request. PostgREST exposes views in the `public`
-- schema alongside tables, serves unauthenticated requests as `anon`, and
-- honours writes to an auto-updatable view. The publishable key is in the
-- browser bundle of every deployment by design, so it is not a secret.
--
-- The HTTP path has NOT been exercised, and will not be against production:
-- proving a destructive write by performing it is not a test. It is proved at
-- the layer where it is decided — the grants, which are what PostgREST obeys —
-- and `scripts/staging.sh anon-probe` runs the read and the rejected write
-- over real PostgREST against staging.
--
-- THE FIX
-- Revoke the lot and grant back only what the application uses. Every call
-- site in `src/repositories/` is a `.select()`; nothing writes through these
-- views, so SELECT for `authenticated` is the whole requirement.
--
-- `security_invoker` is deliberately left `false`. Turning it on would make
-- the views respect RLS and immediately return nothing to a worker, and the
-- only way to give the rows back would be a worker policy on the base tables —
-- which is exactly the cost exposure these views exist to prevent. The right
-- control for a view that reads past RLS is that it is read-only and that only
-- a signed-in role can read it.
-- ============================================================================

REVOKE ALL ON public.inventory_items_worker    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.purchases_worker          FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.purchase_items_worker     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.delivery_platforms_worker FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.inventory_items_worker    TO authenticated;
GRANT SELECT ON public.purchases_worker          TO authenticated;
GRANT SELECT ON public.purchase_items_worker     TO authenticated;
GRANT SELECT ON public.delivery_platforms_worker TO authenticated;

-- `service_role` keeps its full access. It is the key that is never shipped to
-- a browser, and server-side maintenance legitimately needs it.

-- A guard, so the next view added to this schema cannot inherit the same hole.
-- Any view in `public` that reads past RLS (`security_invoker` off) and is
-- readable by `anon`, or writable by `anon` or `authenticated`, fails the
-- migration. The default privileges that caused this are a property of the
-- Supabase project rather than of this repository, so they will keep
-- over-granting every new view; this is what notices.
DO $guard$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(
           c.relname || ' (' ||
           concat_ws(', ',
             CASE WHEN has_table_privilege('anon', c.oid, 'SELECT')
                  THEN 'anon can read' END,
             CASE WHEN has_table_privilege('anon', c.oid, 'INSERT')
                    OR has_table_privilege('anon', c.oid, 'UPDATE')
                    OR has_table_privilege('anon', c.oid, 'DELETE')
                  THEN 'anon can write' END,
             CASE WHEN has_table_privilege('authenticated', c.oid, 'INSERT')
                    OR has_table_privilege('authenticated', c.oid, 'UPDATE')
                    OR has_table_privilege('authenticated', c.oid, 'DELETE')
                  THEN 'authenticated can write' END) || ')',
           '; ' ORDER BY c.relname)
    INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('v', 'm')
    AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                  WHERE option_name = 'security_invoker'), 'false') <> 'true'
    AND (has_table_privilege('anon', c.oid, 'SELECT')
      OR has_table_privilege('anon', c.oid, 'INSERT')
      OR has_table_privilege('anon', c.oid, 'UPDATE')
      OR has_table_privilege('anon', c.oid, 'DELETE')
      OR has_table_privilege('authenticated', c.oid, 'INSERT')
      OR has_table_privilege('authenticated', c.oid, 'UPDATE')
      OR has_table_privilege('authenticated', c.oid, 'DELETE'));

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'These views read past RLS (security_invoker is off) and are over-granted, '
      'so PostgREST will serve them to callers RLS would have stopped: %. '
      'REVOKE ALL FROM PUBLIC, anon, authenticated and GRANT SELECT TO '
      'authenticated, or set security_invoker = true and write a policy.', v_bad;
  END IF;
END $guard$;
