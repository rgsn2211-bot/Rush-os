-- Dated expectation, atomicity and RLS for record_balance_check (B2-6 / B0).
--
-- Run with:  scripts/dev-db.sh test
--
-- Case 1 is the bug this migration exists for: the expected figure has to be
-- what the books said ON THE DATE COUNTED. Measuring a backdated count against
-- today's all-time balance turns every movement since into a discrepancy, and
-- then posts it as one. The same case computes the all-time figure alongside, so
-- the difference between the two is visible rather than asserted.
--
-- This file runs first alphabetically and shares one database with the rest, so
-- it clears its own rows at the end: the later files assert whole-account
-- balances and would read this one's money as theirs.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner    uuid := '22222222-2222-2222-2222-222222222222';
  v_worker   uuid := '11111111-1111-1111-1111-111111111111';
  v_id       uuid;
  v_id2      uuid;
  v_expected bigint;
  v_actual   bigint;
  v_diff     bigint;
  v_alltime  bigint;
  v_n        int;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_worker, 'worker@example.test'), (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;

  -- A register that traded on three days, and a bank account alongside it.
  --   01 Jul  +30.000 register
  --   15 Jul   +5.000 register   <- the day that gets counted
  --   02 Aug   -2.000 register   (after the count)
  --   01 Jul +100.000 bank
  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
     created_by)
  VALUES
    ('in',  'Opening cash',  30000, 'Cash',          '2026-07-01', false,
     'register', v_owner),
    ('in',  'Cash sales',     5000, 'Cash',          '2026-07-15', false,
     'register', v_owner),
    ('out', 'Supplies',       2000, 'Cash',          '2026-08-02', false,
     'register', v_owner),
    ('in',  'Opening bank', 100000, 'Bank transfer', '2026-07-01', false,
     'bank',     v_owner);

  -- ---- 1. the expectation is the balance AS OF the count's date ------------
  -- Counted 35.000 on 15 July and entered later. The books said 35.000 then,
  -- so there is no discrepancy — even though they say 33.000 now.
  v_id := public.record_balance_check('register', '2026-07-15', 35000, true,
                                      'counted at close', v_owner);

  SELECT expected_fils, actual_fils, diff_fils
    INTO v_expected, v_actual, v_diff
    FROM balance_adjustments WHERE id = v_id;

  SELECT coalesce(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_alltime FROM cash_movements WHERE account = 'register';

  IF v_expected IS DISTINCT FROM 35000 THEN
    RAISE EXCEPTION
      'expected_fils is % — the check was measured against the wrong date',
      v_expected;
  END IF;
  IF v_actual IS DISTINCT FROM 35000 OR v_diff IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'actual % diff % (expected 35000 / 0)', v_actual, v_diff;
  END IF;
  -- The figure the old code would have used. If these two were ever equal the
  -- test would be proving nothing.
  IF v_alltime = v_expected THEN
    RAISE EXCEPTION
      'the all-time balance equals the dated one, so this case tests nothing';
  END IF;
  RAISE NOTICE
    'ok  a count dated 15 Jul is measured against 35.000, not today''s %',
    v_alltime;

  -- ---- 2. a check that agrees with the books posts nothing -----------------
  -- Still recorded: it is the evidence the account was reconciled that day.
  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'balance_adjustment' AND source_id = v_id;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a zero-difference check posted % movement(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  a zero difference is recorded but moves no money';

  -- ---- 3. the day counted is included --------------------------------------
  -- A count taken at close of business includes that day's trade. Excluding it
  -- would report the day's own 5.000 as missing.
  v_id2 := public.record_balance_check('register', '2026-07-14', 30000, true,
                                       NULL, v_owner);
  SELECT expected_fils, diff_fils INTO v_expected, v_diff
    FROM balance_adjustments WHERE id = v_id2;
  IF v_expected IS DISTINCT FROM 30000 OR v_diff IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION
      'the day before the 5.000 sale expected % diff %', v_expected, v_diff;
  END IF;
  DELETE FROM balance_adjustments WHERE id = v_id2;
  RAISE NOTICE 'ok  the counted day itself counts; the day before does not';

  -- ---- 4. a real difference posts one tagged, dated movement ---------------
  -- 31.000 counted against 33.000 on the books: 2.000 short.
  v_id2 := public.record_balance_check('register', '2026-08-02', 31000, true,
                                       'two dinars short', v_owner);

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'balance_adjustment' AND source_id = v_id2;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'a shortage posted % movements, not 1', v_n;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cash_movements
     WHERE source_id = v_id2
       AND direction = 'out'          -- money missing leaves the account
       AND amount_fils = 2000
       AND account = 'register'
       AND affects_pl = true          -- the owner said it hits the P&L
       AND method = 'Cash'
       AND occurred_on = DATE '2026-08-02'  -- the count's date, not today
  ) THEN
    RAISE EXCEPTION 'the posted movement is not a 2.000 register outflow on 2 Aug';
  END IF;
  RAISE NOTICE 'ok  a 2.000 shortage posts one tagged outflow dated 2 Aug';

  -- ---- 5. after the adjustment the books agree with the count --------------
  -- The whole point of posting it. Counting the same 31.000 again immediately
  -- must now show no difference; if it does not, the adjustment did not
  -- actually correct the ledger.
  v_id := public.record_balance_check('register', '2026-08-02', 31000, false,
                                      're-count', v_owner);
  SELECT expected_fils, diff_fils INTO v_expected, v_diff
    FROM balance_adjustments WHERE id = v_id;
  IF v_expected IS DISTINCT FROM 31000 OR v_diff IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION
      're-counting the same amount still shows expected % diff %',
      v_expected, v_diff;
  END IF;
  DELETE FROM balance_adjustments WHERE id = v_id;
  RAISE NOTICE 'ok  once adjusted, the books match the count';

  -- ---- 6. an overage posts an inflow ---------------------------------------
  v_id := public.record_balance_check('bank', '2026-08-02', 100500, false,
                                      'found 500 fils', v_owner);
  IF NOT EXISTS (
    SELECT 1 FROM cash_movements
     WHERE source_id = v_id AND direction = 'in' AND amount_fils = 500
       AND account = 'bank' AND method = 'Bank transfer' AND affects_pl = false
  ) THEN
    RAISE EXCEPTION 'an overage did not post a 500 fils inflow to the bank';
  END IF;
  RAISE NOTICE 'ok  stock found posts an inflow, on the account counted';

  -- ---- 7. the accounts stay apart ------------------------------------------
  -- A register check must not see the bank's 100.000. Getting this wrong would
  -- report the whole bank balance as a register overage.
  IF EXISTS (
    SELECT 1 FROM balance_adjustments
     WHERE account = 'register' AND expected_fils > 100000
  ) THEN
    RAISE EXCEPTION 'a register check counted bank money';
  END IF;
  SELECT expected_fils INTO v_expected FROM balance_adjustments WHERE id = v_id;
  IF v_expected IS DISTINCT FROM 100000 THEN
    RAISE EXCEPTION 'the bank check expected %, not its own 100000', v_expected;
  END IF;
  RAISE NOTICE 'ok  each check sees only its own account';

  -- ---- 8. a negative count, and an unknown account, are refused -----------
  BEGIN
    PERFORM public.record_balance_check('register', '2026-08-02', -1, false,
                                        NULL, v_owner);
    RAISE EXCEPTION 'a negative counted balance was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF sqlerrm NOT LIKE '%cannot be negative%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.record_balance_check('savings', '2026-08-02', 1000, false,
                                        NULL, v_owner);
    RAISE EXCEPTION 'a check was recorded against an account that does not exist';
  EXCEPTION WHEN raise_exception THEN
    IF sqlerrm NOT LIKE '%Unknown account%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  a negative count and an unknown account are refused';

  -- ---- 9. deleting a check reverses its movement, together -----------------
  SELECT count(*) INTO v_n FROM cash_movements WHERE source_id = v_id2;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'expected the 2.000 shortage to still be posted';
  END IF;

  PERFORM public.delete_balance_check(v_id2);

  IF EXISTS (SELECT 1 FROM balance_adjustments WHERE id = v_id2) THEN
    RAISE EXCEPTION 'the check survived its own deletion';
  END IF;
  SELECT count(*) INTO v_n FROM cash_movements WHERE source_id = v_id2;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'deleting the check left % movement(s) behind', v_n;
  END IF;
  RAISE NOTICE 'ok  deleting a check removes its movement with it';

  BEGIN
    PERFORM public.delete_balance_check(
      '44444444-4444-4444-8444-444444444444');
    RAISE EXCEPTION 'deleting a check that does not exist reported success';
  EXCEPTION WHEN raise_exception THEN
    IF sqlerrm NOT LIKE '%not found%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  an unknown check is reported, not silently ignored';
END $$;

-- ---- 10. a failure part-way through leaves NEITHER the check nor the movement
-- The check row is inserted first, so when the movement fails the row is
-- already there. Two statements would have left a recorded shortage that never
-- moved any money — the books still wrong, and now with a record claiming they
-- had been corrected.
CREATE OR REPLACE FUNCTION public.t_break_adjustment_leg() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_type = 'balance_adjustment' THEN
    RAISE EXCEPTION 'adjustment movement failed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER t_break_adjustment_leg
  BEFORE INSERT ON cash_movements
  FOR EACH ROW EXECUTE FUNCTION public.t_break_adjustment_leg();

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_checks int;
  v_moves  int;
  v_after  int;
  v_ok     boolean := false;
BEGIN
  SELECT count(*) INTO v_checks FROM balance_adjustments;
  SELECT count(*) INTO v_moves  FROM cash_movements;

  BEGIN
    PERFORM public.record_balance_check('register', '2026-08-03', 99000, true,
                                        NULL, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'the broken check reported success';
  END IF;

  SELECT count(*) INTO v_after FROM balance_adjustments;
  IF v_after IS DISTINCT FROM v_checks THEN
    RAISE EXCEPTION
      'a check survived its failed movement: % rows before, % after',
      v_checks, v_after;
  END IF;
  SELECT count(*) INTO v_after FROM cash_movements;
  IF v_after IS DISTINCT FROM v_moves THEN
    RAISE EXCEPTION 'the failed check left % movements, was %', v_after, v_moves;
  END IF;
  RAISE NOTICE 'ok  a failure part-way through left neither the check nor the movement';
END $$;

DROP TRIGGER t_break_adjustment_leg ON cash_movements;
DROP FUNCTION public.t_break_adjustment_leg();

-- ---- 11. a failed reversal leaves the check and its movement intact ---------
-- The other direction of the same property: a delete that cannot remove the
-- movement must not remove the check either, or the ledger keeps an adjustment
-- nothing accounts for.
CREATE OR REPLACE FUNCTION public.t_block_adjustment_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.source_type = 'balance_adjustment' THEN
    RAISE EXCEPTION 'movement delete failed';
  END IF;
  RETURN OLD;
END;
$$;

DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_id    uuid;
  v_ok    boolean := false;
BEGIN
  v_id := public.record_balance_check('register', '2026-08-04', 30000, true,
                                      NULL, v_owner);

  CREATE TRIGGER t_block_adjustment_delete
    BEFORE DELETE ON cash_movements
    FOR EACH ROW EXECUTE FUNCTION public.t_block_adjustment_delete();

  BEGIN
    PERFORM public.delete_balance_check(v_id);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  DROP TRIGGER t_block_adjustment_delete ON cash_movements;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'the blocked reversal reported success';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM balance_adjustments WHERE id = v_id) THEN
    RAISE EXCEPTION 'the check was deleted although its movement could not be';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cash_movements WHERE source_id = v_id) THEN
    RAISE EXCEPTION 'the movement went after all';
  END IF;
  RAISE NOTICE 'ok  a reversal that cannot complete changes nothing';

  PERFORM public.delete_balance_check(v_id);
END $$;

DROP FUNCTION public.t_block_adjustment_delete();

-- ---- 12. RLS: a worker cannot reconcile an account --------------------------
-- SECURITY INVOKER, so the owner-only policies on both tables still apply. A
-- SECURITY DEFINER function here would have let any login post an adjustment of
-- any size to either account — the one movement type that exists to make the
-- books agree with whatever figure it is given.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_ok     boolean := false;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.record_balance_check('register', '2026-08-05', 1, false,
                                        NULL, v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker was able to record a balance check';
  END IF;
  RAISE NOTICE 'ok  a worker cannot record a balance check (RLS still applies)';
END $$;

-- Leave the shared ledger as it was found: the files that follow assert
-- whole-account balances.
DELETE FROM cash_movements WHERE source_type = 'balance_adjustment';
DELETE FROM balance_adjustments;
DELETE FROM cash_movements
 WHERE account IN ('register', 'bank') AND source_type IS NULL
   AND occurred_on BETWEEN DATE '2026-07-01' AND DATE '2026-08-02';

\echo 'balance_check.sql: all cases passed'
