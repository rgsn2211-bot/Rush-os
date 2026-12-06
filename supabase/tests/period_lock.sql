-- ============================================================================
-- 20260814_period_lock — a closed month cannot silently move
--
-- Run with:  scripts/dev-db.sh test
--
-- The lock exists because a figure in a past month moves whenever anything
-- dated into that month is written, and this codebase has many such paths —
-- one of which, `confirmSettlementReceived`, was found doing it for real.
--
-- So the cases that matter most are the ones that prove the rule is on the
-- TABLE and not on a path: a direct INSERT, a direct UPDATE and a direct DELETE
-- are each refused, by a writer that calls no service at all. If they passed,
-- the guard would only be as good as the list of call sites someone remembered.
--
-- The second group matters just as much in the other direction. A lock that
-- refused every write touching a locked row would make it impossible to
-- reconcile a closed month — and reconciling comes *after* closing. So
-- `cleared_on`, notes and reasons must still be editable, and that is asserted
-- rather than assumed.
--
-- Everything is dated in 2024, which no other test file uses, and the lock is
-- cleared at the end — a lock left behind would make every later test file in
-- the shared cluster fail to write.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_old   uuid;
  v_new   uuid;
  v_exp   uuid;
  v_line  uuid;
  v_clo   uuid;
  v_n     integer;
  v_ok    boolean;
  v_date  date;
  v_txt   text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- ---- 1. the migration closes nothing --------------------------------
  -- Five months of books exist. Closing any of them is the owner's decision,
  -- and a migration that guessed would refuse writes they have not agreed to.
  IF current_lock_through() IS NOT NULL THEN
    RAISE EXCEPTION 'the migration closed the books through %',
      current_lock_through();
  END IF;
  RAISE NOTICE 'ok  the migration closes no period';

  -- Two movements: one that will be inside the locked period, one outside.
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Lock old', 10000, 'Bank transfer', '2024-03-15',
          false, 'bank', v_owner) RETURNING id INTO v_old;
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Lock new', 20000, 'Bank transfer', '2024-05-15',
          false, 'bank', v_owner) RETURNING id INTO v_new;

  PERFORM set_period_lock('2024-03-31', 'march closed', v_owner);
  IF current_lock_through() <> '2024-03-31' THEN
    RAISE EXCEPTION 'the lock reads % rather than 2024-03-31',
      current_lock_through();
  END IF;
  RAISE NOTICE 'ok  closing a period records the date it is closed through';

  -- ---- 2. a direct INSERT into a closed period is refused -------------
  -- No service involved. This is the case that makes the guard worth having.
  v_ok := false;
  BEGIN
    INSERT INTO cash_movements (direction, reason, amount_fils, method,
      occurred_on, affects_pl, account, created_by)
    VALUES ('out', 'Lock backdated', 50000, 'Bank transfer', '2024-02-01',
            false, 'bank', v_owner);
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a movement was backdated into a closed period';
  END IF;
  RAISE NOTICE 'ok  a movement cannot be backdated into a closed period';

  -- ---- 3. a direct UPDATE of a closed row is refused -----------------
  v_ok := false;
  BEGIN
    UPDATE cash_movements SET amount_fils = 99000 WHERE id = v_old;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed movement had its amount changed';
  END IF;

  SELECT amount_fils INTO v_n FROM cash_movements WHERE id = v_old;
  IF v_n <> 10000 THEN
    RAISE EXCEPTION 'the amount is now % rather than 10000', v_n;
  END IF;
  RAISE NOTICE 'ok  a closed amount cannot be changed';

  -- ---- 4. a direct DELETE of a closed row is refused -----------------
  -- The 20.000 BHD withdrawal lost its movement to a delete. In a closed
  -- period that would move the month's figures with no record of the change.
  v_ok := false;
  BEGIN
    DELETE FROM cash_movements WHERE id = v_old;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed movement was deleted';
  END IF;
  RAISE NOTICE 'ok  a closed movement cannot be deleted';

  -- ---- 5. moving a row OUT of a closed period is refused too --------
  -- Re-dating March's payment to May empties March of it. Guarding only the
  -- destination would let a closed month be changed by subtraction.
  v_ok := false;
  BEGIN
    UPDATE cash_movements SET occurred_on = '2024-05-20' WHERE id = v_old;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a movement was moved out of a closed period';
  END IF;

  -- …and INTO one.
  v_ok := false;
  BEGIN
    UPDATE cash_movements SET occurred_on = '2024-03-20' WHERE id = v_new;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a movement was moved into a closed period';
  END IF;
  RAISE NOTICE 'ok  a row can be moved neither into nor out of a closed period';

  -- ---- 6. an open period is untouched -------------------------------
  -- A lock that stopped ordinary work would be worse than none.
  UPDATE cash_movements SET amount_fils = 21000 WHERE id = v_new;
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Lock open', 1000, 'Bank transfer', '2024-04-02',
          false, 'bank', v_owner);
  DELETE FROM cash_movements WHERE reason = 'Lock open';
  RAISE NOTICE 'ok  an open period still takes writes normally';

  -- ---- 7. reconciling a closed month still works -------------------
  -- `cleared_on` is in no report, and a month is reconciled AFTER it closes.
  -- If the lock refused this, closing the books would make the bank
  -- reconciliation built in B5-2c unusable for exactly the months it is for.
  UPDATE cash_movements SET cleared_on = '2024-03-31' WHERE id = v_old;
  SELECT cleared_on INTO v_date FROM cash_movements WHERE id = v_old;
  IF v_date IS DISTINCT FROM '2024-03-31'::date THEN
    RAISE EXCEPTION 'a closed month could not be reconciled';
  END IF;

  -- And a note can still be corrected: the words are not the figures.
  UPDATE cash_movements SET note = 'statement 03/2024' WHERE id = v_old;
  SELECT note INTO v_txt FROM cash_movements WHERE id = v_old;
  IF v_txt <> 'statement 03/2024' THEN
    RAISE EXCEPTION 'a closed movement''s note could not be corrected';
  END IF;
  RAISE NOTICE 'ok  a closed month can still be reconciled and annotated';

  -- ---- 8. inventory usage is guarded, so COGS cannot move ----------
  -- Waste approvals, counts, POS deductions and cost restatements all write
  -- here. Guarding the ledger covers every one of them without a trigger on
  -- each submission table.
  v_ok := false;
  BEGIN
    INSERT INTO inventory_usage (occurred_on, source_type, source_id,
      inventory_item_id, qty_base, cogs_fils)
    VALUES ('2024-03-10', 'waste', gen_random_uuid(),
            (SELECT id FROM inventory_items LIMIT 1), 5, 5000);
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed month''s COGS was added to';
  END IF;
  RAISE NOTICE 'ok  a closed month''s COGS cannot be added to';

  -- ---- 9. an expense is locked by EITHER of its dates -------------
  -- B2-5 separated the P&L period from the payment date, and a locked period
  -- can be closed on either side: a cost recognised in March, or an arrears
  -- payment that left the bank in March for a later period.
  v_ok := false;
  BEGIN
    INSERT INTO expenses (recognised_on, method, total_fils, account,
      created_by)
    VALUES ('2024-03-05', 'Cash', 25000, 'register', v_owner);
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a cost was recognised in a closed month';
  END IF;

  v_ok := false;
  BEGIN
    INSERT INTO expenses (recognised_on, paid_on, method, total_fils, account,
      created_by)
    VALUES ('2024-06-01', '2024-03-20', 'Bank transfer', 25000, 'bank',
            v_owner);
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'money left a closed month on a later period''s expense';
  END IF;
  RAISE NOTICE 'ok  an expense is locked by its P&L date or its payment date';

  -- ---- 10. an unpaid expense in an open month is fine ------------
  -- `paid_on` is NULL, which belongs to no period at all. The trigger spells
  -- that out rather than letting a NULL comparison decide it by accident.
  INSERT INTO expenses (recognised_on, method, total_fils, account, created_by)
  VALUES ('2024-06-01', 'Bank transfer', 25000, 'bank', v_owner);
  DELETE FROM expenses WHERE recognised_on = '2024-06-01';
  RAISE NOTICE 'ok  an unpaid expense belongs to no payment period';

  -- ---- 11. expense lines follow their expense -------------------
  -- They carry no date of their own. The 1,250.000 BHD of salary filed under
  -- "Rent" is a line-level error, so re-categorising a closed month has to be
  -- refused as surely as changing its total.
  --
  -- Recorded while March is still open, then closed around it — the ordinary
  -- way an error ends up inside a closed period. (Moving an existing expense
  -- into one is itself refused, by case 5.)
  PERFORM set_period_lock('2024-02-29', 'march re-opened to record it',
                          v_owner);
  INSERT INTO expenses (recognised_on, method, total_fils, account, created_by)
  VALUES ('2024-03-01', 'Bank transfer', 250000, 'bank', v_owner)
  RETURNING id INTO v_exp;
  INSERT INTO expense_lines (expense_id, category, amount_fils)
  VALUES (v_exp, 'Rent', 250000) RETURNING id INTO v_line;
  PERFORM set_period_lock('2024-03-31', 'march closed again', v_owner);

  v_ok := false;
  BEGIN
    UPDATE expense_lines SET category = 'Salary' WHERE id = v_line;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed month''s expense line was re-categorised';
  END IF;

  -- And the line cannot be deleted out of the closed month either, which is
  -- how a re-categorisation would otherwise be done: delete and re-insert.
  v_ok := false;
  BEGIN
    DELETE FROM daily_closings WHERE id = v_clo;
  DELETE FROM expense_lines WHERE id = v_line;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed month''s expense line was deleted';
  END IF;
  RAISE NOTICE 'ok  an expense line is locked by its expense''s date';

  -- ---- 12. re-opening lets the correction through --------------
  -- The lock is a brake, not a wall: a genuine error in a closed month is
  -- fixed by re-opening, correcting, and closing again. This is the A3
  -- correction — 250.000 BHD of salary filed under "Rent" — done safely.
  PERFORM set_period_lock('2024-02-29', 'march re-opened to fix a category',
                          v_owner);
  UPDATE expense_lines SET category = 'Salary' WHERE id = v_line;
  SELECT category INTO v_txt FROM expense_lines WHERE id = v_line;
  IF v_txt <> 'Salary' THEN
    RAISE EXCEPTION 'the correction did not land after re-opening';
  END IF;
  RAISE NOTICE 'ok  re-opening a period lets a correction through';

  -- ---- 13. re-opening keeps the history -----------------------
  -- Four acts so far, closing and re-opening in turn. Every one is still on
  -- the record, because re-opening inserts rather than deletes.
  SELECT count(*) INTO v_n FROM period_locks;
  IF v_n <> 4 THEN
    RAISE EXCEPTION '% lock records rather than 4', v_n;
  END IF;
  SELECT count(*) INTO v_n FROM period_locks
   WHERE locked_through = '2024-03-31';
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'the records that March was closed are gone';
  END IF;
  RAISE NOTICE 'ok  re-opening a period keeps the record that it was closed';

  -- ---- 14. clearing the lock re-opens everything -------------
  PERFORM clear_period_lock('all re-opened', v_owner);
  IF current_lock_through() IS NOT NULL THEN
    RAISE EXCEPTION 'the books are still closed through %',
      current_lock_through();
  END IF;

  UPDATE cash_movements SET amount_fils = 11000 WHERE id = v_old;
  SELECT amount_fils INTO v_n FROM cash_movements WHERE id = v_old;
  IF v_n <> 11000 THEN
    RAISE EXCEPTION 'the write did not land after clearing the lock';
  END IF;
  RAISE NOTICE 'ok  clearing the lock re-opens every period';

  -- ---- 15. the latest record wins, not the latest date -------
  -- Closing through March and then re-opening to February must leave February,
  -- or a re-opening could never take effect.
  --
  -- This case is why `period_locks` orders on a sequence and not on
  -- `created_at`. Both of these changes happen inside one transaction, where
  -- `now()` returns the same instant for both, so with a timestamp ordering the
  -- "latest" row came back as whichever UUID sorted higher — and the test
  -- failed with the books still closed through March. In production each change
  -- would be its own transaction and it would have looked correct.
  PERFORM set_period_lock('2024-03-31', 'closed again', v_owner);
  PERFORM set_period_lock('2024-02-29', 're-opened again', v_owner);
  IF current_lock_through() <> '2024-02-29' THEN
    RAISE EXCEPTION 'the lock reads % rather than the most recent record',
      current_lock_through();
  END IF;
  RAISE NOTICE 'ok  the most recent record is the lock, not the latest date';

  -- ---- 16. a closed day's revenue cannot be re-stated -------
  -- `daily_closings` is the official revenue record, so it carries its own
  -- trigger. This case also guards the column NAMES in that trigger's
  -- argument list, which are plain strings: when `gross_sales_fils` was
  -- renamed to `net_sales_fils` (B5-3) nothing in Postgres updated them, and a
  -- stale name does not error — `(v_old -> 'gone') IS DISTINCT FROM
  -- (v_new -> 'gone')` is NULL vs NULL, which is false, so the guard would
  -- have waved every revenue edit through in silence.
  --
  -- March is open at this point (case 15 left the lock at 2024-02-29).
  INSERT INTO daily_closings (report_date, status, net_sales_fils,
    cash_sales_fils, total_orders)
  VALUES ('2024-03-10', 'approved', 50000, 50000, 20)
  RETURNING id INTO v_clo;

  PERFORM set_period_lock('2024-03-31', 'march closed over a closing',
    v_owner);

  v_ok := false;
  BEGIN
    UPDATE daily_closings SET net_sales_fils = 90000 WHERE id = v_clo;
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed day''s net sales were re-stated';
  END IF;
  RAISE NOTICE 'ok  a closed day''s net sales cannot be re-stated';

  v_ok := false;
  BEGIN
    UPDATE daily_closings SET status = 'needs_review' WHERE id = v_clo;
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a closed day was un-approved';
  END IF;
  RAISE NOTICE 'ok  a closed day cannot be un-approved';

  -- ...but the owner must still be able to write down what happened.
  UPDATE daily_closings SET notes = 'checked against the bank statement'
   WHERE id = v_clo;
  SELECT notes INTO v_txt FROM daily_closings WHERE id = v_clo;
  IF v_txt IS DISTINCT FROM 'checked against the bank statement' THEN
    RAISE EXCEPTION 'a closed day could not be annotated';
  END IF;
  RAISE NOTICE 'ok  a closed day can still be annotated';

  PERFORM set_period_lock('2024-02-29', 're-opened to tidy up', v_owner);

  -- Clean up: a lock left behind would refuse writes in every later test file.
  DELETE FROM expense_lines WHERE id = v_line;
  DELETE FROM expenses WHERE id = v_exp;
  DELETE FROM cash_movements WHERE reason LIKE 'Lock %';
  DELETE FROM period_locks;
END $$;

-- ---------------------------------------------------------------------------
-- A worker's write is refused too, and they cannot close or re-open
-- ---------------------------------------------------------------------------
-- The trigger runs as whoever is writing. A worker who could not READ the lock
-- row would find no lock and sail through, so the read policy is load-bearing
-- and this is the case that proves it.

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '33333333-3333-3333-3333-333333333333';
  v_item   uuid;
  v_ok     boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  SELECT id INTO v_item FROM inventory_items LIMIT 1;

  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  PERFORM set_period_lock('2024-03-31', 'closed for the worker case', v_owner);

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    INSERT INTO inventory_usage (occurred_on, source_type, source_id,
      inventory_item_id, qty_base, cogs_fils)
    VALUES ('2024-03-10', 'waste', gen_random_uuid(), v_item, 1, 1000);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker wrote into a closed period';
  END IF;
  RAISE NOTICE 'ok  a worker''s write into a closed period is refused';

  v_ok := false;
  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.set_period_lock('2024-12-31', 'worker', v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker closed a period';
  END IF;
  RAISE NOTICE 'ok  a worker cannot close or re-open a period (RLS applies)';

  IF has_function_privilege('public',
       'public.set_period_lock(date, text, uuid)', 'execute')
     OR has_function_privilege('public',
       'public.clear_period_lock(text, uuid)', 'execute') THEN
    RAISE EXCEPTION 'a period-lock function is executable by PUBLIC';
  END IF;
  RAISE NOTICE 'ok  the period-lock functions are granted, not public';

  DELETE FROM inventory_usage WHERE occurred_on <= '2024-12-31';
  DELETE FROM period_locks;
END $$;

\echo 'period_lock.sql: all cases passed'
