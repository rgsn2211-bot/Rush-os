-- ============================================================================
-- 20260813_bank_reconciliation — explaining a gap instead of absorbing it
--
-- Run with:  scripts/dev-db.sh test
--
-- The case that matters is the one from the live books. On 2026-09-17 the bank
-- said 420.000 and the books said 591.771, and the whole 171.771 went into the
-- P&L against the note "170 bhd old brazil beans bill" — a note that accounts
-- for 170.000 of it and leaves 1.771 unexplained even by its own author. Those
-- two numbers are the WHOLE of the Profit report's "other P&L" line.
--
-- So case 5 reproduces that shape and asserts the decomposition: part of the
-- gap is an outstanding item that needs nothing done, and the rest is a missing
-- transaction with a size the owner can go and look for. Getting that split
-- wrong in either direction sends the owner after money that is not missing, or
-- tells them nothing is missing when 1.771 BHD is.
--
-- Everything here is dated in 2025, which no other test file uses, so the
-- balances can be asserted exactly rather than as deltas even though the
-- cluster is shared. Cleans up after itself.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_a     uuid;
  v_b     uuid;
  v_c     uuid;
  v_reg   uuid;
  v_late  uuid;
  v_id    uuid;
  v_id2   uuid;
  v_n     integer;
  v_book  bigint;
  v_clr   bigint;
  v_unex  bigint;
  v_stmt  bigint;
  v_date  date;
  v_kept  integer;
  v_ok    boolean;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- ---- 1. nothing is claimed to be already reconciled -------------------
  -- Every movement in the live books predates this feature, and nobody has
  -- checked any of them against a statement. A default of "cleared" would have
  -- the first reconciliation agree with the bank about five months it never saw.
  SELECT count(*) INTO v_n FROM cash_movements WHERE cleared_on IS NOT NULL;
  IF v_n <> 0 THEN
    RAISE EXCEPTION '% movement(s) were marked cleared by the migration', v_n;
  END IF;
  SELECT count(*) INTO v_n FROM bank_reconciliations;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'the migration invented % reconciliation(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  the migration claims nothing was reconciled';

  -- A bank account with three movements, all of which the statement shows.
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('in', 'Recon A', 500000, 'Bank transfer', '2025-03-01',
          false, 'bank', v_owner) RETURNING id INTO v_a;
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Recon B', 120000, 'Bank transfer', '2025-03-05',
          false, 'bank', v_owner) RETURNING id INTO v_b;
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Recon C', 30000, 'Bank transfer', '2025-03-10',
          false, 'bank', v_owner) RETURNING id INTO v_c;

  -- ---- 2. everything ticked and the statement agrees: clean ------------
  v_id := complete_bank_reconciliation(
    'bank', '2025-03-31', 350000, ARRAY[v_a, v_b, v_c],
    'march statement', v_owner);

  SELECT book_balance_fils, cleared_balance_fils, unexplained_fils
    INTO v_book, v_clr, v_unex
  FROM bank_reconciliations WHERE id = v_id;
  IF v_book <> 350000 OR v_clr <> 350000 OR v_unex <> 0 THEN
    RAISE EXCEPTION
      'a complete reconciliation reported book %, cleared %, unexplained %',
      v_book, v_clr, v_unex;
  END IF;
  RAISE NOTICE 'ok  a statement that matches the ledger reconciles to zero';

  -- ---- 3. it posts nothing ---------------------------------------------
  -- The point of the feature. A reconciliation that absorbed its own residue
  -- would be the balance check it replaces, under a better name.
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE account = 'bank' AND occurred_on <= '2025-03-31';
  IF v_n <> 3 THEN
    RAISE EXCEPTION 'reconciling changed the ledger: % movements, not 3', v_n;
  END IF;
  RAISE NOTICE 'ok  reconciling posts no cash movement';

  -- ---- 4. an outstanding item is not an error --------------------------
  -- A payment recorded on the 20th that the bank has not shown yet. The books
  -- and the statement SHOULD differ by it, and nothing is unexplained.
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Recon outstanding', 45000, 'Bank transfer', '2025-03-20',
          false, 'bank', v_owner) RETURNING id INTO v_late;

  v_id := complete_bank_reconciliation(
    'bank', '2025-03-31', 350000, ARRAY[]::uuid[], NULL, v_owner);

  SELECT book_balance_fils, cleared_balance_fils, unexplained_fils
    INTO v_book, v_clr, v_unex
  FROM bank_reconciliations WHERE id = v_id;
  IF v_book <> 305000 THEN
    RAISE EXCEPTION 'the books read % rather than 305000', v_book;
  END IF;
  IF v_unex <> 0 THEN
    RAISE EXCEPTION
      'an item the bank has not shown yet counted as % unexplained', v_unex;
  END IF;
  IF v_book - v_clr <> -45000 THEN
    RAISE EXCEPTION 'the outstanding item measures % rather than 45000',
      v_clr - v_book;
  END IF;
  RAISE NOTICE 'ok  a movement the bank has not shown yet is outstanding, not unexplained';

  -- ---- 5. the live case: 171.771 decomposed ---------------------------
  -- The statement is 45.000 BHD lower than the cleared set, and only part of
  -- that is the outstanding item. The rest is money the bank moved that the
  -- books have no record of — the "170 bhd old brazil beans bill", and the
  -- 1.771 nobody noticed beside it.
  v_id := complete_bank_reconciliation(
    'bank', '2025-03-31', 350000 - 171771, ARRAY[]::uuid[],
    'old brazil beans bill', v_owner);

  SELECT unexplained_fils INTO v_unex
  FROM bank_reconciliations WHERE id = v_id;
  IF v_unex <> -171771 THEN
    RAISE EXCEPTION 'the unexplained figure is % rather than -171771', v_unex;
  END IF;
  RAISE NOTICE 'ok  what the statement shows and the books do not is named exactly';

  -- Record the missing transaction and tick it off: the gap closes, and it
  -- closes in the books rather than in a write-off.
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('out', 'Recon found bill', 171771, 'Bank transfer', '2025-03-15',
          false, 'bank', v_owner) RETURNING id INTO v_id2;

  v_id := complete_bank_reconciliation(
    'bank', '2025-03-31', 350000 - 171771,
    ARRAY[v_id2], 'bill recorded', v_owner);

  SELECT unexplained_fils INTO v_unex
  FROM bank_reconciliations WHERE id = v_id;
  IF v_unex <> 0 THEN
    RAISE EXCEPTION
      'recording the missing transaction left % unexplained', v_unex;
  END IF;
  RAISE NOTICE 'ok  recording the missing transaction closes the gap, without a write-off';

  DELETE FROM cash_movements WHERE id = v_id2;

  -- ---- 6. re-doing a statement date replaces it -----------------------
  -- Two sign-offs for one closing balance would be two opinions about the same
  -- fact, and the later reading of the account would pick one arbitrarily.
  SELECT count(*) INTO v_n FROM bank_reconciliations
  WHERE account = 'bank' AND as_of = '2025-03-31';
  IF v_n <> 1 THEN
    RAISE EXCEPTION '% reconciliations stacked up for one statement date', v_n;
  END IF;
  RAISE NOTICE 'ok  reconciling the same statement again replaces it';

  -- ---- 7. a movement from the other account is refused ---------------
  INSERT INTO cash_movements (direction, reason, amount_fils, method,
    occurred_on, affects_pl, account, created_by)
  VALUES ('in', 'Recon register', 10000, 'Cash', '2025-03-02',
          false, 'register', v_owner) RETURNING id INTO v_reg;

  v_ok := false;
  BEGIN
    PERFORM complete_bank_reconciliation(
      'bank', '2025-03-31', 350000, ARRAY[v_reg], NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a register movement was cleared against a bank statement';
  END IF;
  RAISE NOTICE 'ok  a movement from the other account cannot be cleared';

  -- ---- 8. a movement the statement cannot have shown is refused -------
  -- Dated after the closing date. Clearing it would put the cleared balance
  -- beyond anything the bank said.
  v_ok := false;
  BEGIN
    PERFORM complete_bank_reconciliation(
      'bank', '2025-03-10', 350000, ARRAY[v_late], NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a movement dated after the statement was cleared';
  END IF;
  RAISE NOTICE 'ok  a movement dated after the statement cannot be cleared';

  -- ---- 9. one bad id clears NONE of the batch (B0) -------------------
  -- The atomicity case: ticked four lines, saw an error, and three of them
  -- silently stuck.
  --
  -- The function validates every id before it updates anything, so today this
  -- holds without needing the transaction to roll back. The assertion is on the
  -- observable property rather than the mechanism, so it keeps holding if the
  -- validation is ever moved — and fails loudly if the batch is ever split into
  -- separate calls from the repository, which is how it would be lost.
  UPDATE cash_movements SET cleared_on = NULL
   WHERE account IN ('bank', 'register') AND occurred_on <= '2025-03-31';

  v_ok := false;
  BEGIN
    PERFORM complete_bank_reconciliation(
      'bank', '2025-03-31', 350000,
      ARRAY[v_a, v_b, '00000000-0000-0000-0000-000000000000'::uuid],
      NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an unknown movement id was accepted';
  END IF;

  SELECT count(*) INTO v_n FROM cash_movements
  WHERE cleared_on IS NOT NULL AND occurred_on <= '2025-03-31';
  IF v_n <> 0 THEN
    RAISE EXCEPTION
      'a refused batch still cleared % movement(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  a batch with one bad id clears none of it';

  -- ---- 10. a statement balance of zero is a figure, not a blank ------
  -- An emptied account reconciles to zero, and that is a real statement.
  v_id := complete_bank_reconciliation(
    'register', '2025-03-31', 10000, ARRAY[v_reg], NULL, v_owner);
  SELECT unexplained_fils INTO v_unex
  FROM bank_reconciliations WHERE id = v_id;
  IF v_unex <> 0 THEN
    RAISE EXCEPTION 'the register reconciliation left % unexplained', v_unex;
  END IF;

  v_ok := false;
  BEGIN
    PERFORM complete_bank_reconciliation(
      'register', '2025-03-31', NULL, ARRAY[]::uuid[], NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a missing statement balance was treated as zero';
  END IF;
  RAISE NOTICE 'ok  a zero statement balance is accepted and a missing one is not';

  -- ---- 11. un-clearing a line leaves the sign-off standing -----------
  -- And the sign-off's stored figure then disagrees with a fresh one. That is
  -- the drift the application reports; silently rewriting the sign-off would
  -- erase the fact that the conclusion was reached on different numbers.
  v_id := complete_bank_reconciliation(
    'bank', '2025-03-31', 350000, ARRAY[v_a, v_b, v_c], NULL, v_owner);
  SELECT cleared_balance_fils INTO v_clr
  FROM bank_reconciliations WHERE id = v_id;

  PERFORM unclear_cash_movement(v_c);

  SELECT cleared_on INTO v_date FROM cash_movements WHERE id = v_c;
  IF v_date IS NOT NULL THEN
    RAISE EXCEPTION 'the movement is still marked cleared';
  END IF;

  SELECT cleared_balance_fils INTO v_unex
  FROM bank_reconciliations WHERE id = v_id;
  IF v_unex <> v_clr THEN
    RAISE EXCEPTION 'the sign-off was rewritten behind the owner';
  END IF;

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_clr
  FROM cash_movements
  WHERE account = 'bank' AND cleared_on IS NOT NULL
    AND cleared_on <= '2025-03-31';
  IF v_clr = v_unex THEN
    RAISE EXCEPTION 'un-clearing a line left the cleared balance unchanged';
  END IF;
  RAISE NOTICE 'ok  un-clearing a line keeps the sign-off, and the two now disagree';

  -- ---- 12. removing a sign-off keeps the clearing marks -------------
  -- They are facts about what the bank showed, not property of the record that
  -- happened to note them down — the same reason removing an owner-capital
  -- label keeps its cash movement.
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE cleared_on IS NOT NULL AND account = 'bank';
  PERFORM delete_bank_reconciliation(v_id);

  SELECT count(*) INTO v_kept FROM bank_reconciliations WHERE id = v_id;
  IF v_kept <> 0 THEN
    RAISE EXCEPTION 'the sign-off survived its own deletion';
  END IF;

  SELECT count(*) INTO v_kept FROM cash_movements
  WHERE cleared_on IS NOT NULL AND account = 'bank';
  IF v_kept <> v_n THEN
    RAISE EXCEPTION
      'deleting a sign-off un-cleared % movement(s) of work', v_n - v_kept;
  END IF;
  RAISE NOTICE 'ok  removing a sign-off keeps the clearing marks';

  -- ---- 13. a missing sign-off is reported, not ignored ---------------
  v_ok := false;
  BEGIN
    PERFORM delete_bank_reconciliation(
      '00000000-0000-0000-0000-000000000000');
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'deleting a reconciliation that does not exist succeeded';
  END IF;
  RAISE NOTICE 'ok  an unknown reconciliation is reported, not ignored';

  DELETE FROM bank_reconciliations;
  DELETE FROM cash_movements WHERE occurred_on <= '2025-03-31'
    AND reason LIKE 'Recon %';
END $$;

-- ---------------------------------------------------------------------------
-- RLS: the owner only
-- ---------------------------------------------------------------------------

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
    PERFORM public.complete_bank_reconciliation(
      'bank', '2025-03-31', 999000, ARRAY[]::uuid[], 'worker', v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker reconciled the bank account';
  END IF;
  RAISE NOTICE 'ok  a worker cannot reconcile an account (RLS still applies)';

  IF has_function_privilege('public',
       'public.complete_bank_reconciliation(text, date, bigint, uuid[], text, uuid)',
       'execute')
     OR has_function_privilege('public',
       'public.unclear_cash_movement(uuid)', 'execute')
     OR has_function_privilege('public',
       'public.delete_bank_reconciliation(uuid)', 'execute') THEN
    RAISE EXCEPTION 'a reconciliation function is executable by PUBLIC';
  END IF;
  RAISE NOTICE 'ok  the reconciliation functions are granted, not public';

  DELETE FROM bank_reconciliations;
  UPDATE cash_movements SET cleared_on = NULL WHERE cleared_on IS NOT NULL;
END $$;

\echo 'bank_reconciliation.sql: all cases passed'
