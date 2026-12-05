-- ============================================================================
-- 20260811_opening_balances — the ledger's starting point
--
-- Run with:  scripts/dev-db.sh test
--
-- An opening balance is the one feature in this remediation that could be
-- MISUSED to do the thing the roadmap forbids: invent a figure that makes the
-- accounts agree. So these cases check not only that it works, but that it
-- cannot be entered twice for one account, that it reaches every balance path
-- rather than only the one it was written for, and that removing it leaves no
-- trace in the ledger.
--
-- Shares the database with the other test files, so it cleans up after itself.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_id     uuid;
  v_id2    uuid;
  v_n      integer;
  v_bal    bigint;
  v_before bigint;
  v_msg    text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- Whatever the shared cluster already holds for the register, measured the
  -- same way the application measures it.
  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_before
  FROM cash_movements WHERE account = 'register';

  -- ---- 1. the migration seeds nothing -----------------------------------
  -- The register reconciles to the fil from its own movements. Seeding an
  -- opening balance would be the plug figure the roadmap forbids.
  SELECT count(*) INTO v_n FROM account_opening_balances;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'the migration invented % opening balance(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  no opening balance was invented by the migration';

  -- ---- 2. recording one posts a tagged movement -------------------------
  v_id := record_opening_balance('register', '2026-06-01', 50000,
                                 'register float at opening', v_owner);

  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'opening_balance' AND source_id = v_id;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'expected one tagged movement, found %', v_n;
  END IF;

  -- It must reach the balance by the same route every other figure does.
  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 50000 THEN
    RAISE EXCEPTION 'the balance moved by % rather than 50000', v_bal - v_before;
  END IF;
  RAISE NOTICE 'ok  an opening balance reaches the balance through the ledger';

  -- ---- 3. it is never trading ------------------------------------------
  -- Writing down what was already in the till is not a month's income.
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_id = v_id AND affects_pl;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'an opening balance was posted as affecting profit';
  END IF;
  RAISE NOTICE 'ok  an opening balance does not touch profit';

  -- ---- 4. it is dated, so an earlier as-at figure excludes it -----------
  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements
  WHERE account = 'register' AND occurred_on <= '2026-05-31';
  IF v_bal <> 0 THEN
    RAISE EXCEPTION 'a balance as at 2026-05-31 sees % of a June float', v_bal;
  END IF;
  RAISE NOTICE 'ok  a float is invisible before the date it existed';

  -- ---- 5. one per account: a second REPLACES, never adds ---------------
  -- The case that matters most. In a continuous ledger a second opening
  -- balance double-counts, because the new period's opening figure is the old
  -- period's closing figure and is already present as movements.
  v_id2 := record_opening_balance('register', '2026-06-01', 70000,
                                  'corrected float', v_owner);
  IF v_id2 IS DISTINCT FROM v_id THEN
    RAISE EXCEPTION 'a second opening balance was created for one account';
  END IF;

  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'opening_balance' AND account = 'register';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'the register carries % opening movements', v_n;
  END IF;

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 70000 THEN
    RAISE EXCEPTION 'replacing added instead: balance moved by %',
      v_bal - v_before;
  END IF;
  RAISE NOTICE 'ok  changing an opening balance replaces it and does not stack';

  -- ---- 6. zero is a recorded answer, not an absent one -----------------
  PERFORM record_opening_balance('bank', '2026-06-01', 0,
                                 'checked — started empty', v_owner);
  SELECT count(*) INTO v_n FROM account_opening_balances WHERE account = 'bank';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'a zero opening balance was not recorded';
  END IF;
  -- But it posts nothing: a zero movement is noise in the cash log.
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'opening_balance' AND account = 'bank';
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'a zero opening balance posted a movement';
  END IF;
  RAISE NOTICE 'ok  zero is recorded as an answer and posts nothing';

  -- ---- 7. a negative opening balance is allowed on the bank ------------
  PERFORM record_opening_balance('bank', '2026-06-01', -12000,
                                 'opened overdrawn', v_owner);
  SELECT direction INTO v_msg FROM cash_movements
  WHERE source_type = 'opening_balance' AND account = 'bank';
  IF v_msg IS DISTINCT FROM 'out' THEN
    RAISE EXCEPTION 'a negative opening balance posted as %', v_msg;
  END IF;
  RAISE NOTICE 'ok  an account can open overdrawn';

  -- ---- 8. an unknown account is refused -------------------------------
  BEGIN
    PERFORM record_opening_balance('petty_cash', '2026-06-01', 1000, NULL,
                                   v_owner);
    RAISE EXCEPTION 'an unknown account was accepted';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg = 'an unknown account was accepted' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  only the two real accounts can have one';

  -- ---- 9. removing it leaves no trace ---------------------------------
  PERFORM delete_opening_balance(v_id);
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'opening_balance' AND source_id = v_id;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'the movement survived the delete';
  END IF;
  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'the register did not return to %, it is at %',
      v_before, v_bal;
  END IF;
  RAISE NOTICE 'ok  removing an opening balance returns the account exactly';

  -- ---- 10. deleting one that is not there is an error, not a no-op ----
  BEGIN
    PERFORM delete_opening_balance(v_id);
    RAISE EXCEPTION 'deleting a missing opening balance succeeded';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg = 'deleting a missing opening balance succeeded' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  deleting one that is gone says so';

  -- ---- cleanup --------------------------------------------------------
  DELETE FROM account_opening_balances;
  DELETE FROM cash_movements WHERE source_type = 'opening_balance';
END $$;

-- ---- 11. a worker cannot set the ledger's starting point --------------
-- Under a real role switch: the suite runs as a superuser, which bypasses RLS.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_ok     boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.record_opening_balance('register', '2026-06-01', 999000,
                                          'worker', v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker set an opening balance';
  END IF;
  RAISE NOTICE 'ok  a worker cannot set an opening balance (RLS still applies)';

  IF has_function_privilege('public',
       'public.record_opening_balance(text, date, bigint, text, uuid)',
       'execute') THEN
    RAISE EXCEPTION 'record_opening_balance is executable by PUBLIC';
  END IF;
  RAISE NOTICE 'ok  the opening-balance functions are granted, not public';

  DELETE FROM account_opening_balances;
  DELETE FROM cash_movements WHERE source_type = 'opening_balance';
END $$;

\echo 'opening_balance.sql: all cases passed'
