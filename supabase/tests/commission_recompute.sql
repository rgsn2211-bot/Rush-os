-- ============================================================================
-- 20260808_delivery_rate_history — effective-dated rates and recompute
--
-- Run with:  scripts/dev-db.sh test
--
-- The case that motivated this: Beanz is configured at 12.5%, yet 421,929 fils
-- of its gross accrued at exactly 10.00%. The rate change never reached the
-- figures and nothing in the data showed that. These cases prove the rate that
-- applied is now recoverable, that a wrong historical accrual can be put right,
-- and that putting it right is reversible and cannot touch money that has
-- already moved.
--
-- Shares the database with the other test files, so it cleans up after itself.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner    uuid := '22222222-2222-2222-2222-222222222222';
  v_plat     uuid;
  v_c1       uuid;  -- closing on 2026-10-10, before the rate change
  v_c2       uuid;  -- closing on 2026-11-10, after it
  v_s1       uuid;
  v_s2       uuid;
  v_rec      uuid;
  v_bps      integer;
  v_fee      bigint;
  v_expected bigint;
  v_n        integer;
  v_msg      text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  INSERT INTO delivery_platforms (name, commission_bps, fixed_fee_fils, active)
  VALUES ('RecomputeTest', 1250, 0, true)
  RETURNING id INTO v_plat;

  -- The migration seeds an opening rate from the platform's configured rate,
  -- dated to its creation. A platform created now would be dated today, which
  -- is after the test's sales dates, so the opening rate is placed explicitly.
  DELETE FROM delivery_platform_rates WHERE platform_id = v_plat;
  INSERT INTO delivery_platform_rates
    (platform_id, effective_from, commission_bps, fixed_fee_fils, created_by)
  VALUES (v_plat, '2026-07-01', 1000, 0, v_owner),      -- 10.00% to start
         (v_plat, '2026-11-01', 1250, 0, v_owner);      -- 12.50% from November

  -- ---- 1. the rate in force is the latest one on or before the date --------
  SELECT commission_bps INTO v_bps
    FROM public.platform_rate_on(v_plat, '2026-10-10');
  IF v_bps IS DISTINCT FROM 1000 THEN
    RAISE EXCEPTION 'October should read the opening 10.00%%, read % bps', v_bps;
  END IF;

  SELECT commission_bps INTO v_bps
    FROM public.platform_rate_on(v_plat, '2026-11-01');
  IF v_bps IS DISTINCT FROM 1250 THEN
    RAISE EXCEPTION 'the change applies from its own first day, read % bps', v_bps;
  END IF;

  SELECT commission_bps INTO v_bps
    FROM public.platform_rate_on(v_plat, '2026-10-31');
  IF v_bps IS DISTINCT FROM 1000 THEN
    RAISE EXCEPTION 'the day before the change should still be 10.00%%, read %',
      v_bps;
  END IF;
  RAISE NOTICE 'ok  the rate in force is the latest one starting on or before the date';

  -- ---- 2. a date before every recorded rate returns NOTHING ---------------
  -- Not zero. A caller that read 0% would wipe the commission silently, which
  -- is how Keeta and Beanz booked no commission on their first sales.
  SELECT count(*) INTO v_n
    FROM public.platform_rate_on(v_plat, '2026-06-30');
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a date before all rates returned % row(s), expected none', v_n;
  END IF;
  RAISE NOTICE 'ok  before the first rate the answer is "unknown", not 0%%';

  -- ---- fixtures: two accrued days, both at the old 10% --------------------
  INSERT INTO daily_closings
    (report_date, status, delivery_sales_fils, gross_sales_fils, created_by)
  VALUES ('2026-10-10', 'approved', 100000, 100000, v_owner)
  RETURNING id INTO v_c1;
  INSERT INTO daily_closings
    (report_date, status, delivery_sales_fils, gross_sales_fils, created_by)
  VALUES ('2026-11-10', 'approved', 200000, 200000, v_owner)
  RETURNING id INTO v_c2;

  INSERT INTO daily_closing_delivery_lines
    (closing_id, platform_id, sales_fils, orders)
  VALUES (v_c1, v_plat, 100000, 10),
         (v_c2, v_plat, 200000, 20);

  -- Accrued at 10% on both days — November's is the Beanz fault in miniature:
  -- the rate moved to 12.5% and the accrual did not.
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils,
     accrued_fee_fils, gross_fils, source_closing_id, auto_created, created_by)
  VALUES ('delivery', 'RecomputeTest', '2026-10-10', '2026-10-10',
          90000, 10000, 100000, v_c1, true, v_owner)
  RETURNING id INTO v_s1;
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils,
     accrued_fee_fils, gross_fils, source_closing_id, auto_created, created_by)
  VALUES ('delivery', 'RecomputeTest', '2026-11-10', '2026-11-10',
          180000, 20000, 200000, v_c2, true, v_owner)
  RETURNING id INTO v_s2;

  -- ---- 3. the recompute corrects only the day whose rate changed ----------
  v_rec := public.recompute_platform_commission(
    v_plat, '2026-10-01', '2026-11-30', 'rate change was missed', v_owner);

  SELECT accrued_fee_fils, expected_fils INTO v_fee, v_expected
    FROM settlements WHERE id = v_s1;
  IF v_fee IS DISTINCT FROM 10000 OR v_expected IS DISTINCT FROM 90000 THEN
    RAISE EXCEPTION 'October already agreed with its rate but moved to %/%',
      v_fee, v_expected;
  END IF;

  SELECT accrued_fee_fils, expected_fils INTO v_fee, v_expected
    FROM settlements WHERE id = v_s2;
  -- 12.50% of 200 000 = 25 000; net 175 000.
  IF v_fee IS DISTINCT FROM 25000 OR v_expected IS DISTINCT FROM 175000 THEN
    RAISE EXCEPTION 'November should accrue 25000/175000, got %/%',
      v_fee, v_expected;
  END IF;
  RAISE NOTICE 'ok  only the day whose rate was wrong was re-accrued';

  -- ---- 4. one audit row, for that day only -------------------------------
  SELECT count(*) INTO v_n FROM commission_recompute_rows
   WHERE recompute_id = v_rec;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'expected 1 audit row (the one day that moved), found %', v_n;
  END IF;

  SELECT accrued_before INTO v_fee FROM commission_recompute_rows
   WHERE recompute_id = v_rec AND settlement_id = v_s2;
  IF v_fee IS DISTINCT FROM 20000 THEN
    RAISE EXCEPTION 'the audit row lost the before-value: %', v_fee;
  END IF;

  SELECT day_count, delta_fils INTO v_n, v_fee
    FROM commission_recomputes WHERE id = v_rec;
  IF v_n IS DISTINCT FROM 1 OR v_fee IS DISTINCT FROM 5000 THEN
    RAISE EXCEPTION 'the summary reads %/% (expected 1 day, +5000)', v_n, v_fee;
  END IF;
  RAISE NOTICE 'ok  the recompute records what it changed, both sides';

  -- ---- 5. the rate used is now recorded on the accrual -------------------
  SELECT commission_bps, commission_fils INTO v_bps, v_fee
    FROM daily_closing_delivery_lines
   WHERE closing_id = v_c2 AND platform_id = v_plat;
  IF v_bps IS DISTINCT FROM 1250 OR v_fee IS DISTINCT FROM 25000 THEN
    RAISE EXCEPTION 'the snapshot reads %bps/% fils', v_bps, v_fee;
  END IF;
  RAISE NOTICE 'ok  which rate produced the figure is answerable from the row';

  -- ---- 6. running it again changes nothing, and says so ------------------
  BEGIN
    PERFORM public.recompute_platform_commission(
      v_plat, '2026-10-01', '2026-11-30', 'again', v_owner);
    RAISE EXCEPTION 'a no-op recompute was recorded as a change';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg NOT LIKE '%already matches its rate%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  a recompute with nothing to do is refused, not recorded';

  -- ---- 7. a reversal puts the figures back exactly ------------------------
  SELECT public.reverse_commission_recompute(v_rec, v_owner) INTO v_n;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'the reversal reported % row(s)', v_n;
  END IF;

  SELECT accrued_fee_fils, expected_fils INTO v_fee, v_expected
    FROM settlements WHERE id = v_s2;
  IF v_fee IS DISTINCT FROM 20000 OR v_expected IS DISTINCT FROM 180000 THEN
    RAISE EXCEPTION 'reversal left %/% (expected 20000/180000)',
      v_fee, v_expected;
  END IF;

  SELECT status INTO v_msg FROM commission_recomputes WHERE id = v_rec;
  IF v_msg IS DISTINCT FROM 'reversed' THEN
    RAISE EXCEPTION 'the recompute still reads %', v_msg;
  END IF;
  RAISE NOTICE 'ok  a reversal restores both figures to the fil';

  -- ---- 8. reversing twice is refused ------------------------------------
  BEGIN
    PERFORM public.reverse_commission_recompute(v_rec, v_owner);
    RAISE EXCEPTION 'a recompute was reversed twice';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg NOT LIKE '%already been reversed%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  a reversed recompute cannot be reversed again';

  -- ---- 9. a reconciled day is never re-accrued ---------------------------
  -- Its money has arrived and its receivable is closed. Moving the expected
  -- amount afterwards would make the ledger disagree with the bank.
  UPDATE settlements SET status = 'received', actual_fils = 180000,
         received_on = '2026-11-20' WHERE id = v_s2;
  BEGIN
    PERFORM public.recompute_platform_commission(
      v_plat, '2026-11-01', '2026-11-30', 'after receipt', v_owner);
    RAISE EXCEPTION 'a received settlement was re-accrued';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg NOT LIKE '%already matches its rate%' THEN RAISE; END IF;
  END;
  SELECT accrued_fee_fils INTO v_fee FROM settlements WHERE id = v_s2;
  IF v_fee IS DISTINCT FROM 20000 THEN
    RAISE EXCEPTION 'a received settlement''s accrual moved to %', v_fee;
  END IF;
  RAISE NOTICE 'ok  a day whose money has arrived is left alone';

  -- ---- 10. a missing rate stops the whole run ----------------------------
  -- Not "charge zero for that day". Partial silence is how the original fault
  -- stayed invisible.
  UPDATE settlements SET status = 'pending', actual_fils = NULL,
         received_on = NULL WHERE id = v_s2;
  DELETE FROM delivery_platform_rates
   WHERE platform_id = v_plat AND effective_from = '2026-07-01';
  BEGIN
    PERFORM public.recompute_platform_commission(
      v_plat, '2026-09-01', '2026-11-30', 'missing rate', v_owner);
    RAISE EXCEPTION 'a day with no rate on record was accrued anyway';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg NOT LIKE '%No rate is on record%' THEN RAISE; END IF;
  END;
  -- And it rolled back: October keeps its figures.
  SELECT accrued_fee_fils INTO v_fee FROM settlements WHERE id = v_s1;
  IF v_fee IS DISTINCT FROM 10000 THEN
    RAISE EXCEPTION 'the failed run left October at %', v_fee;
  END IF;
  RAISE NOTICE 'ok  a missing rate stops the run and leaves nothing changed';

  -- ---- 11. a fixed fee per order is charged per order --------------------
  INSERT INTO delivery_platform_rates
    (platform_id, effective_from, commission_bps, fixed_fee_fils, created_by)
  VALUES (v_plat, '2026-07-01', 1000, 150, v_owner);
  v_rec := public.recompute_platform_commission(
    v_plat, '2026-10-01', '2026-10-31', 'add the per-order fee', v_owner);
  SELECT accrued_fee_fils INTO v_fee FROM settlements WHERE id = v_s1;
  -- 10% of 100 000 = 10 000, plus 10 orders x 150 = 1 500.
  IF v_fee IS DISTINCT FROM 11500 THEN
    RAISE EXCEPTION 'expected 11500 with the per-order fee, got %', v_fee;
  END IF;
  RAISE NOTICE 'ok  the per-order fee is charged per order, not per day';

  -- ---- 12. the period bounds are inclusive and respected -----------------
  PERFORM public.reverse_commission_recompute(v_rec, v_owner);
  BEGIN
    PERFORM public.recompute_platform_commission(
      v_plat, '2026-10-11', '2026-10-31', 'misses the 10th', v_owner);
    RAISE EXCEPTION 'a day outside the period was recomputed';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg NOT LIKE '%already matches its rate%' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  only days inside the period are touched';

  -- ---- clean up ----------------------------------------------------------
  DELETE FROM commission_recompute_rows
   WHERE settlement_id IN (v_s1, v_s2);
  DELETE FROM commission_recomputes WHERE platform_id = v_plat;
  DELETE FROM settlements WHERE id IN (v_s1, v_s2);
  DELETE FROM daily_closing_delivery_lines WHERE platform_id = v_plat;
  DELETE FROM daily_closings WHERE id IN (v_c1, v_c2);
  DELETE FROM delivery_platform_rates WHERE platform_id = v_plat;
  DELETE FROM delivery_platforms WHERE id = v_plat;
END $$;

\echo 'commission_recompute.sql: all cases passed'
