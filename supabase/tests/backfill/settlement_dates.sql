-- Assertions for 20260807_settlement_dates's data backfill.
--
-- Run with:  scripts/dev-db.sh backfill
--
-- Lives outside supabase/tests/*.sql on purpose: the ordinary `test` runner
-- replays every migration first, so there would be no pre-migration nulls for
-- the backfill to act on and every assertion here would pass vacuously.
--
-- What the backfill must do: give every row a date a range query can see.
-- What it must NOT do: move a date that was already recorded, invent an
-- invoice period for a payout, or collapse two genuine payments into one.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_date date;
  v_from date;
  v_to   date;
  v_n    int;
BEGIN
  -- ---- settlements ---------------------------------------------------------

  -- 1. The undated manual settlement now carries the day it was entered.
  SELECT sales_date INTO v_date FROM settlements
   WHERE id = 'f0000000-0000-0000-0000-000000000001';
  IF v_date IS DISTINCT FROM DATE '2026-10-18' THEN
    RAISE EXCEPTION 'manual settlement sales_date is % (expected 2026-10-18)',
      v_date;
  END IF;

  -- 2. The auto settlement's real sales date was not touched. Moving it would
  --    shift a day's accrual into the day the EOD happened to be approved.
  SELECT sales_date INTO v_date FROM settlements
   WHERE id = 'f0000000-0000-0000-0000-000000000002';
  IF v_date IS DISTINCT FROM DATE '2026-10-25' THEN
    RAISE EXCEPTION 'auto settlement sales_date moved to % (expected 2026-10-25)',
      v_date;
  END IF;

  -- No row is left undatable.
  SELECT count(*) INTO v_n FROM settlements WHERE sales_date IS NULL;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% settlement(s) still have no sales date', v_n;
  END IF;

  -- ---- commissions ---------------------------------------------------------

  -- 3. Neither end recorded: anchored to the day it was entered, as one day.
  SELECT period_from, period_to INTO v_from, v_to FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-000000000003';
  IF v_from IS DISTINCT FROM DATE '2026-11-03'
     OR v_to IS DISTINCT FROM DATE '2026-11-03' THEN
    RAISE EXCEPTION 'dateless commission got % .. % (expected 2026-11-03 both)',
      v_from, v_to;
  END IF;

  -- 4. End only: the recorded end is trusted for both, not overwritten with
  --    the entry date.
  SELECT period_from, period_to INTO v_from, v_to FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-000000000004';
  IF v_from IS DISTINCT FROM DATE '2026-10-31'
     OR v_to IS DISTINCT FROM DATE '2026-10-31' THEN
    RAISE EXCEPTION 'end-only commission got % .. % (expected 2026-10-31 both)',
      v_from, v_to;
  END IF;

  -- 5. Start only.
  SELECT period_from, period_to INTO v_from, v_to FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-000000000005';
  IF v_from IS DISTINCT FROM DATE '2026-09-01'
     OR v_to IS DISTINCT FROM DATE '2026-09-01' THEN
    RAISE EXCEPTION 'start-only commission got % .. % (expected 2026-09-01 both)',
      v_from, v_to;
  END IF;

  -- 6. Reversed: straightened, so the day-count arithmetic cannot go negative.
  SELECT period_from, period_to INTO v_from, v_to FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-000000000006';
  IF v_from IS DISTINCT FROM DATE '2026-10-25'
     OR v_to IS DISTINCT FROM DATE '2026-11-05' THEN
    RAISE EXCEPTION 'reversed commission got % .. % (expected 2026-10-25 .. 2026-11-05)',
      v_from, v_to;
  END IF;

  -- 7. A correctly recorded straddling period is left exactly as it was.
  SELECT period_from, period_to INTO v_from, v_to FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-000000000007';
  IF v_from IS DISTINCT FROM DATE '2026-10-25'
     OR v_to IS DISTINCT FROM DATE '2026-11-05' THEN
    RAISE EXCEPTION 'straddling commission moved to % .. %', v_from, v_to;
  END IF;

  -- ---- payouts -------------------------------------------------------------

  -- 8 and 9. Both undated payouts of the identical amount survive, each dated
  -- to its own entry day. Treating equal amounts as duplicates would have
  -- deleted a real 24.565 BHD receipt.
  SELECT count(*) INTO v_n FROM settlement_payments
   WHERE kind = 'payout' AND amount_fils = 24565;
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'expected both 24.565 payouts to survive, found %', v_n;
  END IF;

  SELECT received_on INTO v_date FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-000000000008';
  IF v_date IS DISTINCT FROM DATE '2026-11-24' THEN
    RAISE EXCEPTION 'undated payout received_on is % (expected 2026-11-24)',
      v_date;
  END IF;

  -- 10. A dated payout keeps its date, and keeps its NULL period: a payout is
  --     a single day, and inventing a window for it would spread one receipt
  --     across months it has nothing to do with.
  SELECT received_on, period_from INTO v_date, v_from FROM settlement_payments
   WHERE id = 'f1000000-0000-0000-0000-00000000000a';
  IF v_date IS DISTINCT FROM DATE '2026-11-09' THEN
    RAISE EXCEPTION 'dated payout received_on moved to %', v_date;
  END IF;
  IF v_from IS NOT NULL THEN
    RAISE EXCEPTION 'a payout was given an invoice period (%)', v_from;
  END IF;

  SELECT count(*) INTO v_n FROM settlement_payments
   WHERE kind = 'payout' AND received_on IS NULL;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% payout(s) still have no received date', v_n;
  END IF;

  -- ---- the hole is closed for new rows too ---------------------------------

  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, created_by)
    VALUES ('card', 'commission', 500,
            '22222222-2222-2222-2222-222222222222');
    RAISE EXCEPTION 'a commission with no invoice period was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, created_by)
    VALUES ('card', 'payout', 500,
            '22222222-2222-2222-2222-222222222222');
    RAISE EXCEPTION 'a payout with no received date was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, period_from, period_to, created_by)
    VALUES ('card', 'commission', 500, '2026-11-05', '2026-10-25',
            '22222222-2222-2222-2222-222222222222');
    RAISE EXCEPTION 'a reversed invoice period was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  RAISE NOTICE 'settlement_dates backfill: all assertions passed';
END $$;
