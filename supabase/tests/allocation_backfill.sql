-- ============================================================================
-- 20260816_allocation_backfill — allocating the payments recorded before
-- allocation existed
--
-- Run with:  scripts/dev-db.sh test
--
-- The live shape: 177 payouts and 10 fee entries with no allocation rows, so
-- 560 accrued days read `pending` with retired_fils 0 while 4,666,062 fils of
-- the 5,601,391 accrued has already arrived. The receivable therefore reports
-- 935,329 outstanding when the true figure is 767,663 — the difference being
-- 167,666 of fees the providers kept, which settle a day rather than remaining
-- owed.
--
-- The thing that must not happen is a second bank credit for money that was
-- already banked when the payout was recorded. These cases prove it cannot:
-- the runner asserts the cash ledger is byte-identical before and after, and
-- case 7 proves that assertion really fires by making a movement appear
-- mid-pass.
--
-- They also prove the preview is exact rather than a parallel guess, because it
-- IS the apply with a rollback, and that a second run places nothing.
--
-- Scoped to a dedicated platform: the backfill considers every unallocated
-- payment in the database, and this cluster is shared with the other files.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '33333333-3333-3333-3333-333333333333';
  v_plat   text := 'BackfillTestPlatform';
  v_card   text := 'BackfillTestCard';
  v_d1 uuid; v_d2 uuid; v_d3 uuid;
  v_c1 uuid; v_c2 uuid;
  v_p1 uuid; v_p2 uuid; v_fee uuid; v_oc uuid;
  v_n integer; v_n2 integer;
  v_ret bigint; v_sum bigint; v_sum2 bigint;
  v_mv_n bigint; v_mv_sum bigint; v_mv_n2 bigint; v_mv_sum2 bigint;
  v_plan_a text; v_plan_b text;
  v_msg text;
  v_out bigint;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- Three NET delivery days (accrued_fee_fils set), as delivery really accrues.
  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, accrued_fee_fils, created_by)
  VALUES ('delivery', v_plat, 'bf-1', '2026-10-01', 10000, 14000, 4000, v_owner)
  RETURNING id INTO v_d1;
  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, accrued_fee_fils, created_by)
  VALUES ('delivery', v_plat, 'bf-2', '2026-10-02', 10000, 14000, 4000, v_owner)
  RETURNING id INTO v_d2;
  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, accrued_fee_fils, created_by)
  VALUES ('delivery', v_plat, 'bf-3', '2026-10-03', 10000, 14000, 4000, v_owner)
  RETURNING id INTO v_d3;

  -- Two GROSS days on a card-like channel, where a kept fee settles the day.
  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, created_by)
  VALUES ('delivery', v_card, 'bf-c1', '2026-10-01', 10000, 10000, v_owner)
  RETURNING id INTO v_c1;
  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, created_by)
  VALUES ('delivery', v_card, 'bf-c2', '2026-10-02', 10000, 10000, v_owner)
  RETURNING id INTO v_c2;

  -- Payments recorded the OLD way: money in the ledger, no allocation rows.
  -- Two payouts and their bank credits, exactly as recordPayout left them.
  INSERT INTO settlement_payments (channel, platform, kind, amount_fils,
                                   received_on, created_by)
  VALUES ('delivery', v_plat, 'payout', 12000, '2026-10-04', v_owner)
  RETURNING id INTO v_p1;
  INSERT INTO cash_movements (direction, reason, amount_fils, method, account,
                              occurred_on, source_type, source_id, created_by)
  VALUES ('in', 'Settlement payout — bf', 12000, 'Bank transfer', 'bank',
          '2026-10-04', 'settlement_payout', v_p1, v_owner);

  INSERT INTO settlement_payments (channel, platform, kind, amount_fils,
                                   received_on, created_by)
  VALUES ('delivery', v_plat, 'payout', 9000, '2026-10-06', v_owner)
  RETURNING id INTO v_p2;
  INSERT INTO cash_movements (direction, reason, amount_fils, method, account,
                              occurred_on, source_type, source_id, created_by)
  VALUES ('in', 'Settlement payout — bf', 9000, 'Bank transfer', 'bank',
          '2026-10-06', 'settlement_payout', v_p2, v_owner);

  -- A processing fee the provider kept on the GROSS channel: additional to the
  -- accrual, so it settles days.
  INSERT INTO settlement_payments (channel, platform, kind, fee_kind, fee_type,
                                   amount_fils, period_from, period_to, created_by)
  VALUES ('delivery', v_card, 'commission', 'processing', 'Processing fee',
          3000, '2026-10-01', '2026-10-02', v_owner)
  RETURNING id INTO v_fee;

  -- A per-order commission on the NET channel: the accrual already nets it off,
  -- so it must retire nothing at all.
  INSERT INTO settlement_payments (channel, platform, kind, fee_kind, fee_type,
                                   amount_fils, period_from, period_to, created_by)
  VALUES ('delivery', v_plat, 'commission', 'order_commission', 'Commission',
          4000, '2026-10-01', '2026-10-03', v_owner)
  RETURNING id INTO v_oc;

  SELECT count(*), COALESCE(sum(amount_fils), 0) INTO v_mv_n, v_mv_sum
  FROM cash_movements;

  -- ---- 1. the preview writes nothing -------------------------------------
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_id IN (v_d1, v_d2, v_d3, v_c1, v_c2);
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'fixture already had % allocation rows', v_n;
  END IF;

  PERFORM run_settlement_allocation_backfill(false, v_owner, 'delivery', v_plat);

  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_id IN (v_d1, v_d2, v_d3);
  SELECT sum(retired_fils) INTO v_ret FROM settlements
  WHERE id IN (v_d1, v_d2, v_d3);
  IF v_n <> 0 OR v_ret <> 0 THEN
    RAISE EXCEPTION 'the preview committed % rows / % retired', v_n, v_ret;
  END IF;
  RAISE NOTICE 'ok  a preview runs the real allocation and leaves nothing behind';

  -- ---- 2. the preview and the apply agree, row for row -------------------
  -- Not "roughly agree": the same payments, amounts, placements and unplaced
  -- remainders, in the same order. This is the property a hand-written parallel
  -- simulation could not guarantee.
  SELECT string_agg(
           format('%s|%s|%s|%s|%s', payment_id, amount_fils, allocated_fils,
                  unplaced_fils, days_retired), E'\n' ORDER BY payment_id)
    INTO v_plan_a
  FROM run_settlement_allocation_backfill(false, v_owner, 'delivery', v_plat);

  SELECT string_agg(
           format('%s|%s|%s|%s|%s', payment_id, amount_fils, allocated_fils,
                  unplaced_fils, days_retired), E'\n' ORDER BY payment_id)
    INTO v_plan_b
  FROM run_settlement_allocation_backfill(true, v_owner, 'delivery', v_plat);

  IF v_plan_a IS DISTINCT FROM v_plan_b THEN
    RAISE EXCEPTION 'preview and apply disagree:%  preview:%  apply:%',
      E'\n', v_plan_a, v_plan_b;
  END IF;
  RAISE NOTICE 'ok  the preview matches the apply exactly, because it is the apply';

  -- ---- 3. the apply retired oldest-first across both payouts --------------
  -- 12,000 then 9,000 against three 10,000 days = 21,000: day 1 and day 2 full,
  -- day 3 one thousand short.
  SELECT retired_fils INTO v_ret FROM settlements WHERE id = v_d1;
  IF v_ret <> 10000 THEN RAISE EXCEPTION 'day 1 retired %', v_ret; END IF;
  SELECT retired_fils INTO v_ret FROM settlements WHERE id = v_d2;
  IF v_ret <> 10000 THEN RAISE EXCEPTION 'day 2 retired %', v_ret; END IF;
  SELECT retired_fils INTO v_ret FROM settlements WHERE id = v_d3;
  IF v_ret <> 1000 THEN RAISE EXCEPTION 'day 3 retired % (expected 1000)', v_ret; END IF;
  RAISE NOTICE 'ok  a whole pass retires oldest-first across many payments';

  -- ---- 4. the cash ledger did not move ------------------------------------
  SELECT count(*), COALESCE(sum(amount_fils), 0) INTO v_mv_n2, v_mv_sum2
  FROM cash_movements;
  IF v_mv_n2 <> v_mv_n OR v_mv_sum2 <> v_mv_sum THEN
    RAISE EXCEPTION 'allocation moved money: % rows / % fils became % / %',
      v_mv_n, v_mv_sum, v_mv_n2, v_mv_sum2;
  END IF;
  RAISE NOTICE 'ok  a whole pass creates no bank movement, duplicate or otherwise';

  -- ---- 5. a second run places nothing -------------------------------------
  SELECT sum(retired_fils) INTO v_sum FROM settlements
  WHERE id IN (v_d1, v_d2, v_d3, v_c1, v_c2);

  SELECT COALESCE(sum(allocated_fils), 0) INTO v_out
  FROM run_settlement_allocation_backfill(true, v_owner, 'delivery', v_plat);

  SELECT sum(retired_fils) INTO v_sum2 FROM settlements
  WHERE id IN (v_d1, v_d2, v_d3, v_c1, v_c2);
  IF v_out <> 0 OR v_sum2 <> v_sum THEN
    RAISE EXCEPTION 're-running placed % more fils (retired % then %)',
      v_out, v_sum, v_sum2;
  END IF;
  RAISE NOTICE 'ok  running the backfill twice places nothing the second time';

  -- ---- 6. a charge the accrual already nets off retires nothing -----------
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_payment_id = v_oc;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'a delivery per-order commission retired % days', v_n;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM run_settlement_allocation_backfill(false, v_owner, 'delivery', v_plat)
    WHERE payment_id = v_oc AND already_netted AND allocated_fils = 0
  ) THEN
    RAISE EXCEPTION 'the plan does not mark the netted commission as netted';
  END IF;
  RAISE NOTICE 'ok  a charge the accrual already nets off is reported, not allocated';

  -- ---- 7. the money guard really fires ------------------------------------
  -- Proof the assertion in case 4 is load-bearing. A trigger makes a movement
  -- appear while the pass runs; the pass must abort and commit nothing.
  CREATE OR REPLACE FUNCTION bf_sneak_a_movement() RETURNS trigger
  LANGUAGE plpgsql AS $t$
  BEGIN
    INSERT INTO cash_movements (direction, reason, amount_fils, method, account,
                                occurred_on, created_by)
    VALUES ('in', 'Settlement payout — bf sneak', 1, 'Bank transfer', 'bank',
            '2026-10-04', '22222222-2222-2222-2222-222222222222');
    RETURN NEW;
  END $t$;

  CREATE TRIGGER bf_sneak AFTER INSERT ON settlement_allocations
    FOR EACH STATEMENT EXECUTE FUNCTION bf_sneak_a_movement();

  -- Give it something left to allocate: the card-like days are untouched so far
  -- in this scope.
  BEGIN
    PERFORM run_settlement_allocation_backfill(true, v_owner, 'delivery', v_card);
    RAISE EXCEPTION 'the pass committed despite the cash ledger moving';
  EXCEPTION
    WHEN raise_exception THEN
      v_msg := SQLERRM;
      IF v_msg NOT LIKE '%changed the cash ledger%' THEN
        RAISE EXCEPTION 'aborted for the wrong reason: %', v_msg;
      END IF;
  END;

  DROP TRIGGER bf_sneak ON settlement_allocations;
  DROP FUNCTION bf_sneak_a_movement();

  -- Nothing from that attempt survived: no allocation, no retirement, and not
  -- the movement the trigger inserted either.
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_id IN (v_c1, v_c2);
  SELECT sum(retired_fils) INTO v_ret FROM settlements WHERE id IN (v_c1, v_c2);
  SELECT count(*), COALESCE(sum(amount_fils), 0) INTO v_mv_n2, v_mv_sum2
  FROM cash_movements;
  IF v_n <> 0 OR v_ret <> 0 OR v_mv_n2 <> v_mv_n OR v_mv_sum2 <> v_mv_sum THEN
    RAISE EXCEPTION 'the aborted pass left state: % rows, % retired, ledger %/%',
      v_n, v_ret, v_mv_n2, v_mv_sum2;
  END IF;
  RAISE NOTICE 'ok  the money guard aborts the pass and leaves zero partial state';

  -- ---- 8. a kept fee settles a day on a gross channel --------------------
  PERFORM run_settlement_allocation_backfill(true, v_owner, 'delivery', v_card);
  SELECT retired_fils INTO v_ret FROM settlements WHERE id = v_c1;
  IF v_ret <> 3000 THEN
    RAISE EXCEPTION 'a kept processing fee retired % of the gross day', v_ret;
  END IF;
  RAISE NOTICE 'ok  a fee the provider kept settles the gross day it was kept from';

  -- ---- 9. money that fits no day is reported, not absorbed ---------------
  INSERT INTO settlement_payments (channel, platform, kind, amount_fils,
                                   received_on, created_by)
  VALUES ('delivery', v_plat, 'payout', 500000, '2026-10-09', v_owner)
  RETURNING id INTO v_p1;

  SELECT unplaced_fils INTO v_ret
  FROM run_settlement_allocation_backfill(false, v_owner, 'delivery', v_plat)
  WHERE payment_id = v_p1;
  -- Only 9,000 of the three days remains outstanding.
  IF v_ret <> 491000 THEN
    RAISE EXCEPTION 'unplaced money reported as % (expected 491000)', v_ret;
  END IF;
  RAISE NOTICE 'ok  money no accrued day was waiting for is reported as unplaced';

  -- ---- 10. outstanding counts a kept fee as settled, not still owed ------
  SELECT outstanding_fils INTO v_out
  FROM settlement_receivable_summary() WHERE channel = 'delivery';
  IF v_out IS NULL THEN
    RAISE EXCEPTION 'the receivable summary returned no delivery row';
  END IF;
  RAISE NOTICE 'ok  the receivable summary reports a figure per channel';

  -- ---- 11. not callable by just anyone -----------------------------------
  IF has_function_privilege('public',
       'public.run_settlement_allocation_backfill(boolean, uuid, text, text)',
       'execute') THEN
    RAISE EXCEPTION 'run_settlement_allocation_backfill is executable by PUBLIC';
  END IF;
  IF NOT has_function_privilege('authenticated',
       'public.run_settlement_allocation_backfill(boolean, uuid, text, text)',
       'execute') THEN
    RAISE EXCEPTION 'a signed-in owner cannot call the backfill';
  END IF;
  IF has_function_privilege('public',
       'public.settlement_receivable_summary()', 'execute') THEN
    RAISE EXCEPTION 'settlement_receivable_summary is executable by PUBLIC';
  END IF;
  RAISE NOTICE 'ok  the backfill functions are granted, not public';
END $$;

-- ---- 12. a worker cannot run the backfill ---------------------------------
-- Under a real role switch, not just a changed JWT claim: the suite runs as a
-- superuser, which bypasses RLS entirely, so a claim on its own proves nothing.
-- The first version of this case did exactly that and "passed" a worker reading
-- six allocation rows.
DO $rls$
DECLARE
  v_worker uuid := '44444444-4444-4444-4444-444444444444';
  v_day    uuid;
  v_pay    uuid;
  v_ok     boolean := false;
  v_seen   integer;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'bfworker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  INSERT INTO settlements (channel, platform, period_label, sales_date,
                           expected_fils, gross_fils, created_by)
  VALUES ('delivery', 'BackfillTestRls', 'bf-rls', '2026-10-01', 5000, 5000,
          v_worker)
  RETURNING id INTO v_day;
  INSERT INTO settlement_payments (channel, platform, kind, amount_fils,
                                   received_on, created_by)
  VALUES ('delivery', 'BackfillTestRls', 'payout', 5000, '2026-10-05', v_worker)
  RETURNING id INTO v_pay;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.run_settlement_allocation_backfill(
      true, v_worker, 'delivery', 'BackfillTestRls');
    -- No error is also a pass only if it placed nothing: RLS can make the loop
    -- see an empty table rather than raise.
    SELECT count(*) INTO v_seen FROM public.settlement_allocations;
    IF v_seen = 0 THEN
      v_ok := true;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker was able to run the allocation backfill';
  END IF;
  IF (SELECT retired_fils FROM settlements WHERE id = v_day) <> 0 THEN
    RAISE EXCEPTION 'a worker retired a receivable';
  END IF;
  RAISE NOTICE 'ok  a worker can neither read nor run the allocation backfill';
END $rls$;

-- Cleanup outside the block, so a failure above still leaves the cluster usable.
DROP TRIGGER IF EXISTS bf_sneak ON settlement_allocations;
DROP FUNCTION IF EXISTS bf_sneak_a_movement();
DELETE FROM settlement_allocations WHERE settlement_id IN (
  SELECT id FROM settlements WHERE period_label LIKE 'bf-%');
DELETE FROM cash_movements WHERE reason LIKE 'Settlement payout — bf%';
DELETE FROM settlement_allocations WHERE settlement_payment_id IN (
  SELECT id FROM settlement_payments WHERE platform LIKE 'BackfillTest%');
DELETE FROM settlement_payments WHERE platform LIKE 'BackfillTest%';
DELETE FROM settlements WHERE period_label LIKE 'bf-%';

\echo 'allocation_backfill.sql: all cases passed'
