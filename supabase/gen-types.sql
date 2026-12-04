-- Schema description for scripts/gen-types.mjs, as one JSON document.
--
-- `supabase gen types` runs pg_meta inside a Docker container, and there is no
-- Docker daemon here, so the schema is read straight out of the catalogue
-- instead. Reading the ISOLATED dev cluster — which has every migration in this
-- branch applied — rather than the linked production project, which has only
-- the migrations already approved. Types therefore track the branch.
\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned

SELECT jsonb_pretty(jsonb_build_object(
  'tables', (
    SELECT coalesce(jsonb_agg(t ORDER BY t->>'name'), '[]'::jsonb) FROM (
      SELECT jsonb_build_object(
        'name', c.relname,
        'kind', CASE c.relkind WHEN 'v' THEN 'view'
                               WHEN 'm' THEN 'view'
                               ELSE 'table' END,
        'columns', (
          SELECT jsonb_agg(jsonb_build_object(
                   'name', a.attname,
                   -- The SQL type name, and for an array its element type.
                   'type', format_type(a.atttypid, NULL),
                   'element_type', CASE
                     WHEN e.typname IS NOT NULL THEN format_type(a.atttypid, NULL)
                     ELSE NULL END,
                   'enum', CASE WHEN bt.typtype = 'e' THEN bt.typname ELSE NULL END,
                   'nullable', NOT a.attnotnull,
                   -- A column with a default, or filled in by the database, may
                   -- be left out of an insert.
                   'has_default', a.atthasdef,
                   'generated', a.attgenerated <> '' OR a.attidentity = 'a'
                 ) ORDER BY a.attnum)
            FROM pg_attribute a
            LEFT JOIN pg_type bt ON bt.oid = a.atttypid
            LEFT JOIN pg_type e ON e.oid = bt.typelem AND bt.typcategory = 'A'
           WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        )
      ) AS t
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    ) AS tables
  ),
  'enums', (
    SELECT coalesce(jsonb_agg(e ORDER BY e->>'name'), '[]'::jsonb) FROM (
      SELECT jsonb_build_object(
               'name', t.typname,
               'values', (SELECT jsonb_agg(v.enumlabel ORDER BY v.enumsortorder)
                            FROM pg_enum v WHERE v.enumtypid = t.oid)
             ) AS e
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'public' AND t.typtype = 'e'
    ) AS enums
  ),
  'functions', (
    SELECT coalesce(jsonb_agg(f ORDER BY f->>'name'), '[]'::jsonb) FROM (
      SELECT jsonb_build_object(
               'name', p.proname,
               'args', pg_get_function_arguments(p.oid),
               'returns', pg_get_function_result(p.oid)
             ) AS f
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         -- Only what the app calls through db.rpc: trigger functions and the
         -- helpers migrations define are not part of the API surface.
         AND p.prokind = 'f'
         AND pg_get_function_result(p.oid) <> 'trigger'
         AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
         -- Not the dozens of functions an extension installs (pgcrypto's
         -- pgp_* and gen_random_* among them): they are not this app's API.
         AND NOT EXISTS (
           SELECT 1 FROM pg_depend d
            WHERE d.objid = p.oid AND d.deptype = 'e'
         )
    ) AS functions
  )
));
