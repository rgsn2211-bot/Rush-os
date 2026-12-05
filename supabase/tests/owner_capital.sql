-- ============================================================================
-- 20260812_owner_capital — the owner's own money, as a type
--
-- Run with:  scripts/dev-db.sh test
--
-- Two of these cases matter more than the rest.
--
-- `classify` adopts a movement that is already in the ledger and in every
-- historical balance. If it posted a movement as well, the money would double;
-- if it deleted and re-posted, a correct row would be replaced by a newer one
-- for no reason. So the balance is measured before and after and must not have
-- moved by a single fil, and the movement's id must be the same row afterwards.
--
-- `delete` means two different things depending on how the entry got its
-- movement, and both are destructive if confused: deleting an adopted movement
-- destroys a genuine recorded payment (the way the 20.000 BHD withdrawal lost
-- its ledger entry), and keeping a self-posted one leaves money in an account
-- with nothing to explain it. Both directions are asserted.
--
-- Shares the database with the other test files, so it cleans up after itself
-- and does not rely on what any other file leaves behind.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner   uuid := '22222222-2222-2222-2222-222222222222';
  v_id      uuid;
  v_id2     uuid;
  v_mv      uuid;
  v_mv2     uuid;
  v_n       integer;
  v_bal     bigint;
  v_before  bigint;
  v_kind    text;
  v_amt     bigint;
  v_on      date;
  v_acct    text;
  v_ok      boolean;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- ---- 1. the migration classifies nothing ------------------------------
  -- The shop's existing owner money stays untyped until the owner says so.
  -- A migration that string-matched 'Owner injection' would be guessing at a
  -- historical correction that needs approval.
  SELECT count(*) INTO v_n FROM owner_capital_entries;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'the migration classified % entr(ies) on its own', v_n;
  END IF;
  RAISE NOTICE 'ok  the migration classifies nothing';

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_before
  FROM cash_movements WHERE account = 'register';

  -- ---- 2. a contribution posts one movement, money in -------------------
  v_id := record_owner_capital('contribution', 'register', 250000,
                               '2026-07-01', 'startup cash', v_owner);

  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'owner_capital' AND source_id = v_id;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'expected one tagged movement, found %', v_n;
  END IF;

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 250000 THEN
    RAISE EXCEPTION 'the register moved by % rather than +250000',
      v_bal - v_before;
  END IF;
  RAISE NOTICE 'ok  a contribution reaches the balance through the ledger';

  -- ---- 3. a withdrawal takes money out ----------------------------------
  v_id2 := record_owner_capital('withdrawal', 'register', 20000,
                                '2026-09-12', 'boss draw', v_owner);

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 230000 THEN
    RAISE EXCEPTION 'the register is % rather than +230000 on the start',
      v_bal - v_before;
  END IF;
  RAISE NOTICE 'ok  a withdrawal takes money out of the account';

  -- ---- 4. capital is never trading --------------------------------------
  -- Money in is not revenue and money out is not a cost. If either reached the
  -- P&L, five months of profit would move by the size of the owner's pocket.
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'owner_capital' AND affects_pl;
  IF v_n <> 0 THEN
    RAISE EXCEPTION '% capital movement(s) affect profit and loss', v_n;
  END IF;
  RAISE NOTICE 'ok  capital movements never affect profit and loss';

  -- ---- 5. and it cannot be made to ---------------------------------------
  -- Not merely "the function writes false": the database refuses the row.
  v_ok := false;
  BEGIN
    UPDATE cash_movements SET affects_pl = true
     WHERE source_type = 'owner_capital' AND source_id = v_id;
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'capital was marked as affecting profit and loss';
  END IF;
  RAISE NOTICE 'ok  the database refuses to put capital into the P&L';

  -- ---- 6. zero and negative amounts are refused -------------------------
  v_ok := false;
  BEGIN
    PERFORM record_owner_capital('contribution', 'register', 0,
                                 '2026-07-01', NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a zero contribution was accepted';
  END IF;

  v_ok := false;
  BEGIN
    PERFORM record_owner_capital('withdrawal', 'register', -5000,
                                 '2026-07-01', NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a negative withdrawal was accepted — it would read as money in';
  END IF;
  RAISE NOTICE 'ok  zero and negative amounts are refused';

  -- ---- 7. an unknown kind is refused ------------------------------------
  v_ok := false;
  BEGIN
    PERFORM record_owner_capital('loan', 'register', 100000,
                                 '2026-07-01', NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an unknown capital kind was accepted';
  END IF;
  RAISE NOTICE 'ok  only contribution and withdrawal exist';

  -- ---- 8. removing a self-posted entry takes its movement ---------------
  PERFORM delete_owner_capital(v_id2);
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'owner_capital' AND source_id = v_id2;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'the movement survived its entry';
  END IF;

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 250000 THEN
    RAISE EXCEPTION 'removing the withdrawal left the register at %',
      v_bal - v_before;
  END IF;
  RAISE NOTICE 'ok  removing a recorded entry reverses its movement exactly';

  PERFORM delete_owner_capital(v_id);

  -- =====================================================================
  -- Classifying a movement that is already recorded
  -- =====================================================================

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_before
  FROM cash_movements WHERE account = 'register';

  -- The shape of the shop's real history: a manual movement, no source_type,
  -- the only hint of what it is being a free-text word.
  INSERT INTO cash_movements (
    direction, reason, amount_fils, method, occurred_on,
    affects_pl, account, created_by
  ) VALUES (
    'in', 'Owner injection', 517060, 'Cash', '2026-07-01',
    false, 'register', v_owner
  ) RETURNING id INTO v_mv;

  -- ---- 9. classifying moves no money -----------------------------------
  v_id := classify_cash_movement_as_capital(v_mv, 'was always owner money',
                                            v_owner);

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 517060 THEN
    RAISE EXCEPTION
      'classifying changed the balance by % beyond the movement itself',
      v_bal - v_before - 517060;
  END IF;

  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type = 'owner_capital' AND source_id = v_id;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'expected exactly one movement for the entry, found %', v_n;
  END IF;
  RAISE NOTICE 'ok  classifying an existing movement moves no money';

  -- ---- 10. it adopts the same row, it does not replace it ---------------
  -- A new row would carry a new id and a new created_at to say what the old one
  -- already said correctly.
  SELECT source_id INTO v_mv2 FROM cash_movements WHERE id = v_mv;
  IF v_mv2 IS DISTINCT FROM v_id THEN
    RAISE EXCEPTION 'the original movement was not the one tagged';
  END IF;
  RAISE NOTICE 'ok  the original movement row is adopted, not replaced';

  -- ---- 11. the entry cannot disagree with the movement ------------------
  -- Kind, amount, account and date are all read off the movement, so there is
  -- no parameter through which they could differ.
  SELECT kind, amount_fils, occurred_on, account, adopted_movement
    INTO v_kind, v_amt, v_on, v_acct, v_ok
  FROM owner_capital_entries WHERE id = v_id;
  IF v_kind <> 'contribution' THEN
    RAISE EXCEPTION 'an incoming movement classified as %', v_kind;
  END IF;
  IF v_amt <> 517060 OR v_on <> '2026-07-01' OR v_acct <> 'register' THEN
    RAISE EXCEPTION 'the entry (% on % in %) does not match the movement',
      v_amt, v_on, v_acct;
  END IF;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an adopted entry was not marked as adopted';
  END IF;
  RAISE NOTICE 'ok  the entry takes kind, amount, account and date from the movement';

  -- ---- 12. removing it keeps the money and drops the label --------------
  PERFORM delete_owner_capital(v_id);

  SELECT count(*) INTO v_n FROM cash_movements WHERE id = v_mv;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'un-classifying destroyed a genuine recorded movement';
  END IF;

  SELECT source_type INTO v_kind FROM cash_movements WHERE id = v_mv;
  IF v_kind IS NOT NULL THEN
    RAISE EXCEPTION 'the movement is still tagged %', v_kind;
  END IF;

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_bal
  FROM cash_movements WHERE account = 'register';
  IF v_bal IS DISTINCT FROM v_before + 517060 THEN
    RAISE EXCEPTION 'un-classifying moved the balance by %',
      v_bal - v_before - 517060;
  END IF;
  RAISE NOTICE 'ok  removing a classification keeps the movement and the money';

  -- ---- 13. an outgoing movement becomes a withdrawal -------------------
  UPDATE cash_movements SET direction = 'out' WHERE id = v_mv;
  v_id := classify_cash_movement_as_capital(v_mv, NULL, v_owner);
  SELECT kind INTO v_kind FROM owner_capital_entries WHERE id = v_id;
  IF v_kind <> 'withdrawal' THEN
    RAISE EXCEPTION 'an outgoing movement classified as %', v_kind;
  END IF;
  RAISE NOTICE 'ok  an outgoing movement classifies as a withdrawal';

  -- ---- 14. a movement already owned by another record is refused -------
  -- Stealing it would leave that record pointing at a movement that no longer
  -- points back.
  v_ok := false;
  BEGIN
    PERFORM classify_cash_movement_as_capital(v_mv, NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a movement was classified twice';
  END IF;
  RAISE NOTICE 'ok  a movement that belongs to a record cannot be reclassified';

  PERFORM delete_owner_capital(v_id);

  -- ---- 15. a P&L movement is refused, not silently cleared -------------
  -- The owner has already seen this figure in a profit report. Clearing the
  -- flag here would move that report without saying so.
  UPDATE cash_movements SET affects_pl = true, direction = 'in'
   WHERE id = v_mv;
  v_ok := false;
  BEGIN
    PERFORM classify_cash_movement_as_capital(v_mv, NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a profit-affecting movement was quietly turned into capital';
  END IF;
  RAISE NOTICE 'ok  a P&L movement is refused rather than silently cleared';

  -- ---- 16. a missing record is an error, not a no-op -------------------
  v_ok := false;
  BEGIN
    PERFORM delete_owner_capital('00000000-0000-0000-0000-000000000000');
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'deleting a capital entry that does not exist succeeded';
  END IF;
  RAISE NOTICE 'ok  an unknown capital entry is reported, not ignored';

  DELETE FROM cash_movements WHERE id = v_mv;
END $$;

-- ---------------------------------------------------------------------------
-- RLS: the owner only
-- ---------------------------------------------------------------------------
-- The suite runs as `postgres`, which bypasses RLS, so setting a JWT claim
-- alone would prove nothing. `set local role authenticated` is what makes the
-- policy apply.

DO $$
DECLARE
  v_worker uuid := '33333333-3333-3333-3333-333333333333';
  v_ok     boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.record_owner_capital('withdrawal', 'register', 50000,
                                        '2026-09-12', 'worker', v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker recorded an owner withdrawal';
  END IF;
  RAISE NOTICE 'ok  a worker cannot record owner capital (RLS still applies)';

  IF has_function_privilege('public',
       'public.record_owner_capital(text, text, bigint, date, text, uuid)',
       'execute')
     OR has_function_privilege('public',
       'public.classify_cash_movement_as_capital(uuid, text, uuid)',
       'execute')
     OR has_function_privilege('public',
       'public.delete_owner_capital(uuid)', 'execute') THEN
    RAISE EXCEPTION 'a capital function is executable by PUBLIC';
  END IF;
  RAISE NOTICE 'ok  the capital functions are granted, not public';

  DELETE FROM owner_capital_entries;
  DELETE FROM cash_movements WHERE source_type = 'owner_capital';
END $$;

\echo 'owner_capital.sql: all cases passed'
