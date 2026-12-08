-- ============================================================================
-- Rush OS — Post-migration verification, run against staging
--
-- Every check prints PASS or FAIL with the figures, and the file exits non-zero
-- if any check fails. Run it immediately after applying the twenty migrations
-- to a seeded staging database:
--
--   scripts/staging.sh rehearse
--
-- These are the checks the pre-deployment review asks for in §7 stage 5,
-- written as assertions rather than as instructions to look at a screen.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $verify$
DECLARE
  v_fail  integer := 0;
  v_n     bigint;
  v_m     bigint;
  v_txt   text;

  PROCEDURE_NOTE text;
BEGIN
  RAISE NOTICE '';
  RAISE NOTICE '=== Rush OS staging verification ===';
  RAISE NOTICE '';

  -- -- 1. Schema arrived -----------------------------------------------------
  -- The four renames are the deploy hazard, so confirm each landed and the old
  -- name is gone. A column that exists under BOTH names would mean a migration
  -- added rather than renamed, which is the silent-divergence class the whole
  -- remediation is about.
  FOR v_txt IN
    SELECT x FROM (VALUES
      ('expenses.recognised_on'), ('settlements.accrued_fee_fils'),
      ('settlements.retired_fils'), ('daily_closings.net_sales_fils')
    ) t(x)
  LOOP
    SELECT count(*) INTO v_n FROM information_schema.columns
    WHERE table_schema='public'
      AND table_name = split_part(v_txt,'.',1)
      AND column_name = split_part(v_txt,'.',2);
    IF v_n = 1 THEN RAISE NOTICE 'PASS  % exists', v_txt;
    ELSE RAISE NOTICE 'FAIL  % missing', v_txt; v_fail := v_fail + 1; END IF;
  END LOOP;

  FOR v_txt IN
    SELECT x FROM (VALUES
      ('expenses.spent_on'), ('settlements.fee_fils'),
      ('settlements.actual_fils'), ('daily_closings.gross_sales_fils')
    ) t(x)
  LOOP
    SELECT count(*) INTO v_n FROM information_schema.columns
    WHERE table_schema='public'
      AND table_name = split_part(v_txt,'.',1)
      AND column_name = split_part(v_txt,'.',2);
    IF v_n = 0 THEN RAISE NOTICE 'PASS  % is gone (renamed, not duplicated)', v_txt;
    ELSE RAISE NOTICE 'FAIL  % still present alongside its new name', v_txt;
      v_fail := v_fail + 1; END IF;
  END LOOP;

  -- -- 2. Volume over the PostgREST cap -------------------------------------
  -- The cap itself can only be exercised through PostgREST, which is what the
  -- Node check in scripts/staging.sh does. This asserts the DATA is there to
  -- exercise it: a 900-row table proves nothing about a 1,000-row limit.
  FOR v_txt, v_m IN
    SELECT * FROM (VALUES ('inventory_usage', 1000::bigint),
                          ('pos_sales_rows', 1000::bigint),
                          ('pos_raw_rows', 1000::bigint)) t(a,b)
  LOOP
    EXECUTE format('SELECT count(*) FROM %I', v_txt) INTO v_n;
    IF v_n > v_m THEN
      RAISE NOTICE 'PASS  % holds % rows, over the % cap', v_txt, v_n, v_m;
    ELSE
      RAISE NOTICE 'FAIL  % holds only % rows — cannot test the % cap',
        v_txt, v_n, v_m;
      v_fail := v_fail + 1;
    END IF;
  END LOOP;

  -- -- 3. The fee_kind backfill read the labels correctly -------------------
  -- Production's real fee rows are in the seed, so these are production's real
  -- figures. order_commission on delivery must NOT reach the P&L; the card and
  -- BenefitPay processing fees must.
  SELECT COALESCE(sum(amount_fils),0) INTO v_n FROM settlement_payments
  WHERE kind='commission' AND channel='delivery' AND fee_kind='order_commission';
  IF v_n = 236392 THEN
    RAISE NOTICE 'PASS  delivery order_commission = 236,392 (stays out of the P&L)';
  ELSE
    RAISE NOTICE 'FAIL  delivery order_commission = % (expected 236,392)', v_n;
    v_fail := v_fail + 1;
  END IF;

  SELECT COALESCE(sum(amount_fils),0) INTO v_n FROM settlement_payments
  WHERE kind='commission' AND channel IN ('card','benefitpay')
    AND fee_kind='processing';
  IF v_n = 167666 THEN
    RAISE NOTICE 'PASS  card + BenefitPay processing = 167,666 (reaches the P&L)';
  ELSE
    RAISE NOTICE 'FAIL  card + BenefitPay processing = % (expected 167,666)', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- Nothing may be left untyped: the CHECK allows NULL only on a payout, and a
  -- NULL fee_kind is what would silently drop a fee from the P&L.
  SELECT count(*) INTO v_n FROM settlement_payments
  WHERE kind='commission' AND fee_kind IS NULL;
  IF v_n = 0 THEN RAISE NOTICE 'PASS  every recorded fee is typed';
  ELSE RAISE NOTICE 'FAIL  % fees have no fee_kind and would vanish from the P&L', v_n;
    v_fail := v_fail + 1; END IF;

  -- -- 4. The fee line is unchanged by the migration ------------------------
  -- §4a of the review: the old rule excluded by channel, the new one by kind,
  -- and on the conservative backfill they agree exactly. Computed here both
  -- ways over 1 Aug - 3 Dec.
  SELECT COALESCE(sum(
    CASE WHEN sp.channel <> 'delivery'
          AND sp.period_to >= DATE '2026-08-01'
          AND sp.period_to <  DATE '2026-12-04'
         THEN sp.amount_fils ELSE 0 END), 0) INTO v_n
  FROM settlement_payments sp WHERE sp.kind='commission';

  SELECT COALESCE(sum(
    CASE WHEN NOT fee_is_additional_to_accrual(sp.channel, sp.fee_kind) THEN 0
         WHEN LEAST(COALESCE(sp.period_to, sp.period_from), DATE '2026-12-03')
              < GREATEST(COALESCE(sp.period_from, sp.period_to), DATE '2026-08-01')
           THEN 0
         ELSE round(sp.amount_fils::numeric
              * (LEAST(COALESCE(sp.period_to, sp.period_from), DATE '2026-12-03')
                 - GREATEST(COALESCE(sp.period_from, sp.period_to), DATE '2026-08-01') + 1)
              / (COALESCE(sp.period_to, sp.period_from)
                 - COALESCE(sp.period_from, sp.period_to) + 1))
    END), 0) INTO v_m
  FROM settlement_payments sp WHERE sp.kind='commission';

  IF v_n = v_m THEN
    RAISE NOTICE 'PASS  fee line unchanged by the migration: % both ways', v_n;
  ELSE
    RAISE NOTICE 'FAIL  fee line moved: % under the old rule, % under the new',
      v_n, v_m;
    v_fail := v_fail + 1;
  END IF;

  -- -- 5. The allocation backfill ran and left nothing to do ---------------
  SELECT count(*) INTO v_n FROM settlement_allocations;
  IF v_n > 0 THEN
    RAISE NOTICE 'PASS  20260810 allocated history: % allocation rows', v_n;
  ELSE
    RAISE NOTICE 'FAIL  no allocation rows — the backfill in 20260810 did not run';
    v_fail := v_fail + 1;
  END IF;

  SELECT count(*) INTO v_n
  FROM run_settlement_allocation_backfill(false)
  WHERE allocated_fils > 0;
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  a re-run would place nothing: the backfill is complete';
  ELSE
    RAISE NOTICE 'FAIL  % payments could still be allocated', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- -- 6. Allocation created no bank movement ------------------------------
  -- One movement per payout, no more. This is the duplicate-credit question.
  SELECT count(*) INTO v_n FROM settlement_payments WHERE kind='payout';
  SELECT count(*) INTO v_m FROM cash_movements WHERE source_type='settlement_payout';
  IF v_n = v_m THEN
    RAISE NOTICE 'PASS  % payouts, % bank movements — one each, none duplicated',
      v_n, v_m;
  ELSE
    RAISE NOTICE 'FAIL  % payouts but % bank movements', v_n, v_m;
    v_fail := v_fail + 1;
  END IF;

  SELECT count(*) INTO v_n FROM (
    SELECT source_id FROM cash_movements
    WHERE source_type='settlement_payout' AND source_id IS NOT NULL
    GROUP BY source_id HAVING count(*) > 1) d;
  IF v_n = 0 THEN RAISE NOTICE 'PASS  no payout has two bank movements';
  ELSE RAISE NOTICE 'FAIL  % payouts have more than one bank movement', v_n;
    v_fail := v_fail + 1; END IF;

  -- -- 7. Retired never exceeds accrued ------------------------------------
  SELECT count(*) INTO v_n FROM settlements WHERE retired_fils > expected_fils;
  IF v_n = 0 THEN RAISE NOTICE 'PASS  no day is retired beyond what it accrued';
  ELSE RAISE NOTICE 'FAIL  % days are over-retired', v_n; v_fail := v_fail + 1; END IF;

  -- A day marked received must actually be settled, and vice versa.
  SELECT count(*) INTO v_n FROM settlements
  WHERE (status='received') <> (retired_fils >= expected_fils);
  IF v_n = 0 THEN RAISE NOTICE 'PASS  every status agrees with its retired total';
  ELSE RAISE NOTICE 'FAIL  % days disagree with their own retired total', v_n;
    v_fail := v_fail + 1; END IF;

  -- -- 8. The three-date backfill --------------------------------------------
  -- paid_on must come from the expense's own movement, not from its period: the
  -- arrears case differs by up to twelve weeks and that was the whole point.
  SELECT count(*) INTO v_n FROM expenses WHERE recognised_on IS NULL;
  IF v_n = 0 THEN RAISE NOTICE 'PASS  every expense has a recognition date';
  ELSE RAISE NOTICE 'FAIL  % expenses have no recognised_on', v_n;
    v_fail := v_fail + 1; END IF;

  SELECT count(*) INTO v_n FROM expenses e
  JOIN cash_movements m ON m.source_type='expense' AND m.source_id=e.id
  WHERE e.paid_on IS DISTINCT FROM m.occurred_on;
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  every paid_on matches its own cash movement';
  ELSE
    RAISE NOTICE 'FAIL  % expenses have a paid_on that is not their movement date', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- -- 9. Delivery lines carry the fee that was actually accrued ----------
  -- 20260808 backfills `commission_fils` from each day's settlement, and
  -- deliberately leaves `commission_bps` / `fixed_fee_fils` NULL on history:
  -- the platform's rate at the time was never recorded anywhere, and a line's
  -- fee alone cannot be split back into a percentage and a per-order fee. The
  -- first version of this check asserted a rate snapshot on history and failed
  -- all 486 lines — the check was wrong, not the migration. Snapshots exist on
  -- lines written after the deploy, and on any day a recompute has corrected.
  SELECT count(*) INTO v_n FROM daily_closing_delivery_lines l
  JOIN daily_closings c ON c.id = l.closing_id
  JOIN delivery_platforms p ON p.id = l.platform_id
  JOIN settlements s ON s.source_closing_id = l.closing_id
                    AND s.channel = 'delivery' AND s.platform = p.name
  WHERE l.commission_fils IS NULL AND s.accrued_fee_fils IS NOT NULL;
  SELECT count(*) INTO v_m FROM daily_closing_delivery_lines;
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  every delivery line with an accrual carries its fee (of % lines)', v_m;
  ELSE
    RAISE NOTICE 'FAIL  % delivery lines have an accrual but no fee recorded', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- History has no rate, by design. Assert that explicitly so a future
  -- migration that starts inventing one is noticed.
  SELECT count(*) INTO v_n FROM daily_closing_delivery_lines
  WHERE commission_bps IS NOT NULL;
  RAISE NOTICE 'NOTE  % of % delivery lines carry a rate snapshot (history has none, by design)',
    v_n, v_m;

  -- -- 10. The expense audit trail cannot be rewritten ----------------------
  -- Not "a policy exists": the trigger is the layer a service-role key cannot
  -- bypass, so prove it raises.
  -- The first version of this check named columns that do not exist, so it
  -- "passed" on an undefined-column error without testing anything. It now
  -- inserts a real row, confirms the insert worked, and only then tries to
  -- change it — so a pass means the trigger refused a change that was
  -- genuinely attempted.
  DECLARE
    v_edit uuid;
    v_blocked boolean := false;
  BEGIN
    -- `edited_by` is a real profile chosen from the database being verified,
    -- not a fixed uuid. A hardcoded one existed in the synthetic seed and does
    -- not exist in production, so this check used to die on a foreign key
    -- before reaching the trigger it is here to test — and took the three
    -- checks after it down with it.
    INSERT INTO expense_edits (expense_id, before_json, after_json, edited_by, note)
    SELECT e.id, '{"a":1}'::jsonb, '{"a":2}'::jsonb,
           (SELECT p.id FROM profiles p ORDER BY p.role, p.id LIMIT 1),
           'verification probe'
    FROM expenses e LIMIT 1
    RETURNING id INTO v_edit;

    IF v_edit IS NULL THEN
      RAISE NOTICE 'FAIL  could not append to expense_edits at all';
      v_fail := v_fail + 1;
    ELSE
      BEGIN
        UPDATE expense_edits SET note = 'tampered' WHERE id = v_edit;
      EXCEPTION WHEN OTHERS THEN
        v_blocked := true;
      END;
      IF v_blocked THEN
        RAISE NOTICE 'PASS  expense_edits appended, then refused an update';
      ELSE
        RAISE NOTICE 'FAIL  an expense_edits row was updated — history is mutable';
        v_fail := v_fail + 1;
      END IF;

      v_blocked := false;
      BEGIN
        DELETE FROM expense_edits WHERE id = v_edit;
      EXCEPTION WHEN OTHERS THEN
        v_blocked := true;
      END;
      IF v_blocked THEN
        RAISE NOTICE 'PASS  expense_edits refuses a delete';
      ELSE
        RAISE NOTICE 'FAIL  an expense_edits row was deleted — history is erasable';
        v_fail := v_fail + 1;
      END IF;
    END IF;
  END;

  -- -- 11. RLS is on everywhere it should be --------------------------------
  SELECT count(*) INTO v_n FROM pg_tables t
  WHERE t.schemaname='public'
    AND t.tablename IN ('settlement_allocations','cost_restatements',
                        'inventory_cost_history','platform_invoices',
                        'delivery_platform_rates','account_opening_balances',
                        'owner_capital_movements','bank_reconciliations',
                        'period_locks','expense_edits')
    AND NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace ns ON ns.oid=c.relnamespace
      WHERE ns.nspname='public' AND c.relname=t.tablename AND c.relrowsecurity);
  IF v_n = 0 THEN RAISE NOTICE 'PASS  RLS is enabled on every new table';
  ELSE RAISE NOTICE 'FAIL  % new tables have RLS disabled', v_n;
    v_fail := v_fail + 1; END IF;

  -- -- 12. SECURITY DEFINER functions name pg_temp --------------------------
  -- Postgres searches the temporary schema FIRST unless it is named, so a
  -- definer function with `SET search_path = public` alone can be handed a temp
  -- table in place of a real one. This is the defect the review found.
  SELECT count(*) INTO v_n FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname='public' AND p.prosecdef
    AND NOT EXISTS (
      SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
      WHERE cfg LIKE 'search_path=%' AND cfg LIKE '%pg_temp%');
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  every SECURITY DEFINER function names pg_temp';
  ELSE
    RAISE NOTICE 'FAIL  % SECURITY DEFINER functions omit pg_temp', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- -- 13. Views that read past RLS are read-only, and not anonymous --------
  -- The four `*_worker` views are declared `security_invoker = false` so a
  -- worker can read operational rows without a cost column. That is correct,
  -- but it means RLS does not apply to them, so the GRANT is the only control
  -- left. Supabase's default privileges grant ALL on every new object in
  -- `public` to `anon` and `authenticated`, and the `GRANT SELECT TO
  -- authenticated` each migration ended with added without subtracting — so
  -- `anon` held SELECT, UPDATE and DELETE on all four, on production.
  SELECT count(*) INTO v_n
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('v','m')
    AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                  WHERE option_name = 'security_invoker'), 'false') <> 'true'
    AND has_table_privilege('anon', c.oid, 'SELECT');
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  no RLS-bypassing view is readable by anon';
  ELSE
    RAISE NOTICE 'FAIL  % RLS-bypassing view(s) readable without signing in', v_n;
    v_fail := v_fail + 1;
  END IF;

  SELECT count(*) INTO v_n
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('v','m')
    AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                  WHERE option_name = 'security_invoker'), 'false') <> 'true'
    AND (has_table_privilege('anon', c.oid, 'INSERT')
      OR has_table_privilege('anon', c.oid, 'UPDATE')
      OR has_table_privilege('anon', c.oid, 'DELETE')
      OR has_table_privilege('authenticated', c.oid, 'INSERT')
      OR has_table_privilege('authenticated', c.oid, 'UPDATE')
      OR has_table_privilege('authenticated', c.oid, 'DELETE'));
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  no RLS-bypassing view can be written through';
  ELSE
    RAISE NOTICE 'FAIL  % RLS-bypassing view(s) are writable — a write lands on '
                 'the base table with RLS off', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- And the views still do their job: a signed-in role can read them, which is
  -- the thing an over-zealous REVOKE would break.
  SELECT count(*) INTO v_n
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'v'
    AND c.relname LIKE '%\_worker'
    AND has_table_privilege('authenticated', c.oid, 'SELECT');
  IF v_n = 4 THEN
    RAISE NOTICE 'PASS  all 4 worker views are still readable by authenticated';
  ELSE
    RAISE NOTICE 'FAIL  % of 4 worker views readable by authenticated — the '
                 'revoke overshot and worker pages will be empty', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- -- 14. No cost column reachable through a worker view -------------------
  -- The reason these views exist. Row-level security cannot hide a column, so
  -- the projection is the control, and a later `CREATE OR REPLACE VIEW` that
  -- adds `stock_value_fils` back would undo it silently.
  SELECT count(*) INTO v_n
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name LIKE '%\_worker'
    AND column_name ~ 'cost|price|fils|value|margin|profit|bps';
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  no worker view exposes a cost column';
  ELSE
    RAISE NOTICE 'FAIL  % cost column(s) reachable through a worker view', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- -- 15. 20260819's count appliers exist, and only the right ones are
  -- --     callable ---------------------------------------------------------
  -- The branch's code CALLS these on every count approval and correction, so
  -- a deploy without the migration breaks approving a count outright. This is
  -- the check that proves the two are in step.
  SELECT count(*) INTO v_n
  FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace
    AND proname IN ('apply_count_approval', 'apply_count_edit',
                    'revert_count_stock', 'check_count_guard',
                    'apply_count_plan_lines');
  IF v_n = 5 THEN
    RAISE NOTICE 'PASS  all 5 count appliers exist';
  ELSE
    RAISE NOTICE 'FAIL  % of 5 count appliers exist', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- All five must be callable by `authenticated`, helpers included. That reads
  -- backwards for something named internal, so the reason is worth stating:
  -- these appliers are deliberately NOT SECURITY DEFINER, so RLS still applies
  -- to the caller and is the control — and Postgres therefore checks EXECUTE on
  -- each NESTED call against the caller too. An entry point that can be called
  -- but whose helper cannot fails at run time with `permission denied for
  -- function ...` on every single approval. `REVOKE ... FROM PUBLIC` in the
  -- migration marks the helpers internal and strips the implicit grant; it is
  -- not the security boundary and must not be mistaken for one.
  --
  -- What actually keeps a worker out: inventory_items, inventory_cost_history
  -- and inventory_usage each carry owner/pos_manager policies with USING AND
  -- WITH CHECK and no worker policy, so a worker calling a helper directly
  -- moves nothing. Proven in supabase/tests/function_privileges.sql, which
  -- also drives a real approval and a real correction as role `authenticated`.
  SELECT count(*) INTO v_n
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('apply_count_approval', 'apply_count_edit',
                      'revert_count_stock', 'check_count_guard',
                      'apply_count_plan_lines')
    AND has_function_privilege('authenticated', p.oid, 'EXECUTE');
  IF v_n = 5 THEN
    RAISE NOTICE 'PASS  all 5 count appliers are callable by authenticated';
  ELSE
    RAISE NOTICE 'FAIL  only % of 5 count appliers are callable by '
                 'authenticated — approving a count would fail with '
                 '"permission denied for function"', v_n;
    v_fail := v_fail + 1;
  END IF;

  -- The general form of the same trap, over the whole schema: any caller-rights
  -- function a session can call that in turn calls one it cannot.
  SELECT count(*) INTO v_n
  FROM (
    WITH f AS (
      SELECT p.oid, p.proname, p.prosrc, p.prosecdef,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS callable
        FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
    )
    SELECT 1
      FROM f caller
      JOIN f callee ON caller.oid <> callee.oid
                   AND caller.prosrc ~ ('public\.' || callee.proname || '\s*\(')
     WHERE caller.callable AND NOT caller.prosecdef AND NOT callee.callable
  ) s;
  IF v_n = 0 THEN
    RAISE NOTICE 'PASS  no caller-rights function calls one authenticated '
                 'cannot execute';
  ELSE
    RAISE NOTICE 'FAIL  % nested call(s) authenticated cannot execute', v_n;
    v_fail := v_fail + 1;
  END IF;

  RAISE NOTICE '';
  IF v_fail = 0 THEN
    RAISE NOTICE '=== all checks passed ===';
  ELSE
    RAISE EXCEPTION '% check(s) FAILED — see above', v_fail;
  END IF;
END $verify$;
