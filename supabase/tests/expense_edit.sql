-- Atomicity and RLS proof for update_expense_with_movement (B0 / B2-1).
--
-- Run with:  scripts/dev-db.sh reset && scripts/dev-db.sh test
--
-- Each case either prints "ok ..." or raises. The point of these is that they
-- exercise the REAL function in a REAL Postgres: a mid-operation failure must
-- leave zero partial state, which no application-level test can prove.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_exp    uuid;
  v_mv     record;
  v_n      int;
  v_err    text;
BEGIN
  -- ---- fixtures -----------------------------------------------------------
  INSERT INTO auth.users (id, email) VALUES
    (v_worker, 'worker@example.test'), (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;

  -- An expense recorded as Cash, the September shape: paid from the till.
  INSERT INTO expenses (recognised_on, method, account, total_fils, created_by)
  VALUES ('2026-09-26', 'Cash', 'register', 99500, v_owner)
  RETURNING id INTO v_exp;

  INSERT INTO expense_lines (expense_id, category, amount_fils, description)
  VALUES (v_exp, 'Utilities', 99500, 'Electricity');

  INSERT INTO cash_movements (
    direction, reason, amount_fils, method, occurred_on,
    affects_pl, account, source_type, source_id, created_by)
  VALUES ('out', 'Expense — Cash', 99500, 'Cash', '2026-09-26',
          true, 'register', 'expense', v_exp, v_owner);

  -- ---- 1. method change moves the money to the other account --------------
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-09-26', NULL, '2026-09-26', 'Bank transfer', 'bank', NULL, 99500,
    '[{"category":"Utilities","amount_fils":99500,"description":"Electricity"}]'::jsonb,
    'Expense — Bank transfer', v_owner);

  SELECT * INTO v_mv FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;

  IF v_mv.account IS DISTINCT FROM 'bank' OR v_mv.method IS DISTINCT FROM 'Bank transfer' THEN
    RAISE EXCEPTION 'method change did not move the movement: account=% method=%',
      v_mv.account, v_mv.method;
  END IF;
  IF v_mv.amount_fils IS DISTINCT FROM 99500 OR v_mv.occurred_on IS DISTINCT FROM DATE '2026-09-26' THEN
    RAISE EXCEPTION 'amount or date drifted during the edit';
  END IF;

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'expected exactly one movement after the edit, found %', v_n;
  END IF;

  SELECT account INTO v_mv FROM expenses WHERE id = v_exp;
  IF v_mv.account IS DISTINCT FROM 'bank' THEN
    RAISE EXCEPTION 'the expense itself still says %', v_mv.account;
  END IF;

  RAISE NOTICE 'ok  Cash -> Bank transfer moved both the expense and its movement';

  -- ---- 2. the expense keeps its identity ----------------------------------
  -- The whole point of B2-1: correcting an expense must not destroy and
  -- re-create it, because that loses the audit trail and any reference to it.
  IF NOT EXISTS (SELECT 1 FROM expenses WHERE id = v_exp) THEN
    RAISE EXCEPTION 'the expense id did not survive the edit';
  END IF;
  SELECT count(*) INTO v_n FROM expense_edits WHERE expense_id = v_exp;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'expected one audit row, found %', v_n;
  END IF;
  -- The before snapshot must still hold the original, wrong state.
  SELECT count(*) INTO v_n FROM expense_edits
   WHERE expense_id = v_exp
     AND before_json #>> '{expense,account}' = 'register'
     AND after_json  #>> '{expense,account}' = 'bank';
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'the audit snapshots do not show register -> bank';
  END IF;
  RAISE NOTICE 'ok  the expense kept its id and the edit is on record';

  -- ---- 3. lines are replaced wholesale ------------------------------------
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-09-26', NULL, '2026-09-26', 'Bank transfer', 'bank', 'split later', 100000,
    '[{"category":"Utilities","amount_fils":60000,"description":"Electricity"},
      {"category":"Other","amount_fils":40000,"description":null}]'::jsonb,
    'Expense — Bank transfer', v_owner);

  SELECT count(*) INTO v_n FROM expense_lines WHERE expense_id = v_exp;
  IF v_n IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'expected 2 lines, found %', v_n; END IF;
  SELECT sum(amount_fils) INTO v_n FROM expense_lines WHERE expense_id = v_exp;
  IF v_n IS DISTINCT FROM 100000 THEN RAISE EXCEPTION 'lines sum to %, not 100000', v_n; END IF;
  SELECT amount_fils INTO v_n FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;
  IF v_n IS DISTINCT FROM 100000 THEN
    RAISE EXCEPTION 'the movement did not follow the new total (%)', v_n;
  END IF;
  RAISE NOTICE 'ok  lines replaced and the movement followed the new total';

  -- ---- 4. a zero total leaves no movement ---------------------------------
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-09-26', NULL, '2026-09-26', 'Bank transfer', 'bank', NULL, 0,
    '[{"category":"Utilities","amount_fils":0,"description":null}]'::jsonb,
    'Expense — Bank transfer', v_owner);
  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a zero expense should post no movement, found %', v_n;
  END IF;
  RAISE NOTICE 'ok  a zero total posts no movement';

  -- ---- 4b. three dates: arrears ------------------------------------------
  -- August's rent paid in November. The cost belongs to August, it fell due in
  -- August, and the cash left in November. The movement must follow the payment
  -- date, never the recognition period: backdating it would falsify the ledger.
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-08-01', '2026-08-05', '2026-11-09', 'Bank transfer', 'bank',
    'August rent, paid late', 250000,
    '[{"category":"Rent","amount_fils":250000}]'::jsonb,
    'Expense — Bank transfer', v_owner);

  SELECT * INTO v_mv FROM expenses WHERE id = v_exp;
  IF v_mv.recognised_on IS DISTINCT FROM DATE '2026-08-01'
     OR v_mv.due_on IS DISTINCT FROM DATE '2026-08-05'
     OR v_mv.paid_on IS DISTINCT FROM DATE '2026-11-09' THEN
    RAISE EXCEPTION 'the three dates did not store separately: % / % / %',
      v_mv.recognised_on, v_mv.due_on, v_mv.paid_on;
  END IF;

  SELECT * INTO v_mv FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;
  IF v_mv.occurred_on IS DISTINCT FROM DATE '2026-11-09' THEN
    RAISE EXCEPTION 'the movement was dated % instead of the payment date',
      v_mv.occurred_on;
  END IF;
  RAISE NOTICE 'ok  recognised Aug 1, due Aug 5, cash left Nov 9 — three facts, kept apart';

  -- ---- 4c. unpaid: no movement at all -------------------------------------
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-12-01', '2026-12-15', NULL, 'Bank transfer', 'bank',
    'not paid yet', 250000,
    '[{"category":"Rent","amount_fils":250000}]'::jsonb,
    'Expense — Bank transfer', v_owner);

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'an unpaid expense posted % movements', v_n;
  END IF;
  SELECT paid_on INTO v_mv FROM expenses WHERE id = v_exp;
  IF v_mv.paid_on IS NOT NULL THEN
    RAISE EXCEPTION 'paid_on was filled in for an unpaid expense';
  END IF;
  RAISE NOTICE 'ok  an unpaid expense is recognised but moves no money';

  -- ---- 4d. and paying it later posts the movement then ---------------------
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-12-01', '2026-12-15', '2026-12-20', 'Bank transfer', 'bank',
    'paid late', 250000,
    '[{"category":"Rent","amount_fils":250000}]'::jsonb,
    'Expense — Bank transfer', v_owner);
  SELECT * INTO v_mv FROM cash_movements
   WHERE source_type = 'expense' AND source_id = v_exp;
  IF v_mv.occurred_on IS DISTINCT FROM DATE '2026-12-20' THEN
    RAISE EXCEPTION 'paying an unpaid expense did not post on the payment date';
  END IF;
  RAISE NOTICE 'ok  recording the payment posts the movement on that date';

  -- Put it back to a real amount for the atomicity cases.
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-09-26', NULL, '2026-09-26', 'Bank transfer', 'bank', NULL, 99500,
    '[{"category":"Utilities","amount_fils":99500,"description":"Electricity"}]'::jsonb,
    'Expense — Bank transfer', v_owner);

  -- ---- 5. ATOMICITY: a rejected edit changes nothing ----------------------
  -- Each of these must fail, and the expense must be byte-identical afterwards.
  DECLARE
    v_snapshot jsonb;
    v_now      jsonb;
  BEGIN
    SELECT jsonb_build_object(
             'e', to_jsonb(e),
             'l', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id)
                     FROM expense_lines l WHERE l.expense_id = e.id),
             'm', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id)
                     FROM cash_movements m
                    WHERE m.source_type='expense' AND m.source_id = e.id))
      INTO v_snapshot FROM expenses e WHERE e.id = v_exp;

    -- 5a. an unknown account
    BEGIN
      PERFORM public.update_expense_with_movement(
        v_exp, '2026-10-01', NULL, '2026-10-01', 'Cash', 'petty_cash', NULL, 50000,
        '[{"category":"Other","amount_fils":50000}]'::jsonb, 'x', v_owner);
      RAISE EXCEPTION 'an unknown account was accepted';
    EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      IF v_err = 'an unknown account was accepted' THEN RAISE; END IF;
    END;

    -- 5b. no lines
    BEGIN
      PERFORM public.update_expense_with_movement(
        v_exp, '2026-10-01', NULL, '2026-10-01', 'Cash', 'register', NULL, 50000,
        '[]'::jsonb, 'x', v_owner);
      RAISE EXCEPTION 'an empty line list was accepted';
    EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      IF v_err = 'an empty line list was accepted' THEN RAISE; END IF;
    END;

    -- 5c. a negative total
    BEGIN
      PERFORM public.update_expense_with_movement(
        v_exp, '2026-10-01', NULL, '2026-10-01', 'Cash', 'register', NULL, -1,
        '[{"category":"Other","amount_fils":-1}]'::jsonb, 'x', v_owner);
      RAISE EXCEPTION 'a negative total was accepted';
    EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      IF v_err = 'a negative total was accepted' THEN RAISE; END IF;
    END;

    -- 5d. a line that violates a table constraint, AFTER the expense row and
    --     the movement have already been written inside the function. This is
    --     the case only a real transaction can pass: the expense update, the
    --     line delete and the movement delete must all roll back.
    BEGIN
      PERFORM public.update_expense_with_movement(
        v_exp, '2026-10-01', NULL, '2026-10-01', 'Cash', 'register', 'should vanish', 50000,
        '[{"category":null,"amount_fils":50000}]'::jsonb, 'x', v_owner);
      RAISE EXCEPTION 'a null category was accepted';
    EXCEPTION WHEN not_null_violation THEN
      NULL; -- expected: expense_lines.category is NOT NULL
    END;

    SELECT jsonb_build_object(
             'e', to_jsonb(e),
             'l', (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id)
                     FROM expense_lines l WHERE l.expense_id = e.id),
             'm', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id)
                     FROM cash_movements m
                    WHERE m.source_type='expense' AND m.source_id = e.id))
      INTO v_now FROM expenses e WHERE e.id = v_exp;

    IF v_now - 'e' IS DISTINCT FROM v_snapshot - 'e'
       OR v_now #>> '{e,spent_on}' IS DISTINCT FROM v_snapshot #>> '{e,spent_on}'
       OR v_now #>> '{e,method}'   IS DISTINCT FROM v_snapshot #>> '{e,method}'
       OR v_now #>> '{e,account}'  IS DISTINCT FROM v_snapshot #>> '{e,account}'
       OR COALESCE(v_now #>> '{e,note}', '') IS DISTINCT FROM COALESCE(v_snapshot #>> '{e,note}', '')
       OR v_now #>> '{e,total_fils}' IS DISTINCT FROM v_snapshot #>> '{e,total_fils}' THEN
      RAISE EXCEPTION 'a failed edit left partial state behind: % vs %',
        v_now, v_snapshot;
    END IF;
    RAISE NOTICE 'ok  four rejected edits left zero partial state';
  END;

  -- ---- 6. an expense that does not exist ----------------------------------
  BEGIN
    PERFORM public.update_expense_with_movement(
      gen_random_uuid(), '2026-10-01', NULL, '2026-10-01', 'Cash', 'register', NULL, 1000,
      '[{"category":"Other","amount_fils":1000}]'::jsonb, 'x', v_owner);
    RAISE EXCEPTION 'editing a missing expense succeeded';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
    IF v_err = 'editing a missing expense succeeded' THEN RAISE; END IF;
    RAISE NOTICE 'ok  a missing expense is reported, not silently created';
  END;
END $$;

-- ---- 7. RLS: a worker cannot edit an expense -------------------------------
-- Run outside the DO block so the role switch is real. The function is
-- SECURITY INVOKER, so the worker's own policies apply: it cannot even see the
-- row, so the edit must fail rather than succeed invisibly.
DO $$
DECLARE
  v_exp uuid;
  v_ok  boolean := false;
BEGIN
  SELECT id INTO v_exp FROM expenses ORDER BY created_at LIMIT 1;
  PERFORM set_config('request.jwt.claim.sub',
                     '11111111-1111-1111-1111-111111111111', true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.update_expense_with_movement(
      v_exp, '2026-10-01', NULL, '2026-10-01', 'Cash', 'register', 'worker edit', 1000,
      '[{"category":"Other","amount_fils":1000}]'::jsonb, 'x',
      '11111111-1111-1111-1111-111111111111');
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker was able to edit an expense';
  END IF;
  RAISE NOTICE 'ok  a worker cannot edit an expense (RLS still applies)';
END $$;

\echo 'expense_edit.sql: all cases passed'
