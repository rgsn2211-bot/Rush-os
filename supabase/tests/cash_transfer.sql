-- Atomicity and RLS proof for transfer_register_to_bank (B0 / B2-3).
--
-- Run with:  scripts/dev-db.sh test
--
-- The point of these is that no application-level test can prove them: they
-- exercise the real function in a real Postgres, where a failure part-way
-- through must leave the ledger exactly as it was. Case 4 reproduces the old
-- two-insert behaviour alongside, so the difference is visible rather than
-- asserted.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_id     uuid;
  v_id2    uuid;
  v_n      int;
  v_reg    bigint;
  v_bank   bigint;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_worker, 'worker@example.test'), (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;

  -- 50.000 BHD in the till to start, so the money can be seen moving.
  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
     created_by)
  VALUES ('in', 'Opening cash', 50000, 'Cash', '2026-07-01', false, 'register',
          v_owner);

  -- ---- 1. both legs post, as one transfer ----------------------------------
  v_id := public.transfer_register_to_bank(20000, '2026-07-05', 'evening run',
                                           v_owner);

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'cash_transfer' AND source_id = v_id;
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'a transfer posted % legs, not 2', v_n;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cash_movements
     WHERE source_id = v_id AND direction = 'out' AND account = 'register'
       AND amount_fils = 20000 AND affects_pl = false
  ) OR NOT EXISTS (
    SELECT 1 FROM cash_movements
     WHERE source_id = v_id AND direction = 'in' AND account = 'bank'
       AND amount_fils = 20000 AND affects_pl = false
  ) THEN
    RAISE EXCEPTION 'the two legs are not out-of-register and in-to-bank';
  END IF;
  RAISE NOTICE 'ok  one transfer posts exactly two legs under one id';

  -- ---- 2. money moved, total unchanged -------------------------------------
  -- A deposit is not income. If the total changes, money was invented or lost.
  SELECT
    coalesce(sum(CASE WHEN direction = 'in' THEN amount_fils
                      ELSE -amount_fils END), 0)
    INTO v_reg FROM cash_movements WHERE account = 'register';
  SELECT
    coalesce(sum(CASE WHEN direction = 'in' THEN amount_fils
                      ELSE -amount_fils END), 0)
    INTO v_bank FROM cash_movements WHERE account = 'bank';

  IF v_reg IS DISTINCT FROM 30000 OR v_bank IS DISTINCT FROM 20000 OR v_reg + v_bank IS DISTINCT FROM 50000 THEN
    RAISE EXCEPTION 'register % bank % (expected 30000 / 20000)', v_reg, v_bank;
  END IF;
  RAISE NOTICE 'ok  30.000 in the till, 20.000 in the bank, 50.000 in total';

  -- ---- 3. two identical deposits are two transfers -------------------------
  v_id2 := public.transfer_register_to_bank(20000, '2026-07-05', NULL, v_owner);
  IF v_id2 = v_id THEN
    RAISE EXCEPTION 'two deposits shared one transfer id';
  END IF;
  -- Same lesson as the 24.565 BHD payout pair: identical value and date is not
  -- evidence of a duplicate.
  RAISE NOTICE 'ok  two deposits of equal value on one day stay distinct';

  -- ---- 5. a zero or negative transfer is refused ---------------------------
  BEGIN
    PERFORM public.transfer_register_to_bank(0, '2026-07-05', NULL, v_owner);
    RAISE EXCEPTION 'a zero transfer was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF sqlerrm NOT LIKE '%more than zero%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  a zero transfer is refused';
END $$;

-- ---- 4. a failure part-way through leaves NEITHER leg ------------------------
-- A trigger that raises on the bank leg stands in for any mid-operation
-- failure: a constraint, a crash, a lost connection. The register leg has
-- already been written when it fires, so this is the case that used to destroy
-- money, and the one a compensating delete could not cover.
CREATE OR REPLACE FUNCTION public.t_break_bank_leg() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.account = 'bank' AND NEW.source_type = 'cash_transfer' THEN
    RAISE EXCEPTION 'bank leg failed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER t_break_bank_leg
  BEFORE INSERT ON cash_movements
  FOR EACH ROW EXECUTE FUNCTION public.t_break_bank_leg();

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_before int;
  v_after  int;
  v_ok     boolean := false;
BEGIN
  SELECT count(*) INTO v_before FROM cash_movements;

  BEGIN
    PERFORM public.transfer_register_to_bank(20000, '2026-07-06', NULL,
                                             v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'the broken transfer reported success';
  END IF;

  SELECT count(*) INTO v_after FROM cash_movements;
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION
      'a half transfer survived: % rows before, % after', v_before, v_after;
  END IF;
  IF EXISTS (
    SELECT 1 FROM cash_movements
     WHERE occurred_on = DATE '2026-07-06' AND source_type = 'cash_transfer'
  ) THEN
    RAISE EXCEPTION 'the register leg of the failed transfer is still there';
  END IF;
  RAISE NOTICE 'ok  a failure part-way through left neither leg';
END $$;

-- The same failure through two separate statements, which is what the
-- application did before this migration. Each statement commits on its own, so
-- the register leg survives: money out of the till that never reached the bank.
-- This is not a bug being tested — it is the behaviour being replaced, kept here
-- so the atomicity above cannot be mistaken for something Postgres does anyway.
INSERT INTO cash_movements
  (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
   source_type, source_id, created_by)
VALUES ('out', 'Deposit to bank', 20000, 'Cash', '2026-07-07', false,
        'register', 'cash_transfer', '33333333-3333-4333-8333-333333333333',
        '22222222-2222-2222-2222-222222222222');

DO $$
DECLARE
  v_ok boolean := false;
BEGIN
  BEGIN
    INSERT INTO cash_movements
      (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
       source_type, source_id, created_by)
    VALUES ('in', 'Deposit from register', 20000, 'Bank transfer', '2026-07-07',
            false, 'bank', 'cash_transfer',
            '33333333-3333-4333-8333-333333333333',
            '22222222-2222-2222-2222-222222222222');
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'the trigger did not fire for the separate-statement case';
  END IF;
END $$;

DO $$
DECLARE
  v_n int;
BEGIN
  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_id = '33333333-3333-4333-8333-333333333333';
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'expected the old path to leave exactly 1 orphan leg, found %', v_n;
  END IF;
  RAISE NOTICE
    'ok  the old two-insert path leaves an orphan leg — which is the point';
END $$;

DROP TRIGGER t_break_bank_leg ON cash_movements;
DROP FUNCTION public.t_break_bank_leg();

DELETE FROM cash_movements
 WHERE source_id = '33333333-3333-4333-8333-333333333333';

-- ---- 6. reversing a transfer takes both legs --------------------------------
-- `removeCashTransfer` deletes by (source_type, source_id), never by row id, so
-- one leg can never be removed on its own.
DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_id    uuid;
  v_n     int;
BEGIN
  v_id := public.transfer_register_to_bank(5000, '2026-07-08', NULL, v_owner);
  DELETE FROM cash_movements
   WHERE source_type = 'cash_transfer' AND source_id = v_id;
  SELECT count(*) INTO v_n FROM cash_movements WHERE source_id = v_id;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'reversing a transfer left % leg(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  reversing a transfer removes both legs';
END $$;

-- ---- 7. RLS: a worker cannot move money -------------------------------------
-- The function is SECURITY INVOKER, so the owner-only policy on cash_movements
-- still applies. A SECURITY DEFINER function here would have handed the till to
-- anyone with a login.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_ok     boolean := false;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.transfer_register_to_bank(1000, '2026-07-09', NULL,
                                             v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker was able to transfer money to the bank';
  END IF;
  RAISE NOTICE 'ok  a worker cannot transfer money (RLS still applies)';
END $$;

\echo 'cash_transfer.sql: all cases passed'
