-- ============================================================================
-- Backfill assertions for 20260810_settlement_allocations
--
-- Run with:  scripts/dev-db.sh backfill
--
-- The migration replays every receipt in the order it happened and retires the
-- days it paid for. Without that, five months of history keeps reading
-- `pending` and the feature does nothing for the data that motivated it.
--
-- These assertions check the reconstruction moves no money, retires the right
-- days in the right order, and reports what it cannot place.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_ret    bigint;
  v_status text;
  v_recv   date;
  v_owed   bigint;
  v_alloc  bigint;
  v_n      integer;
BEGIN
  -- ---- 1. the oldest days cleared, in order ------------------------------
  SELECT status, retired_fils INTO v_status, v_ret
  FROM settlements WHERE id = 'aa000001-0000-0000-0000-000000000001';
  IF v_status IS DISTINCT FROM 'received' OR v_ret IS DISTINCT FROM 10000 THEN
    RAISE EXCEPTION 'the first card day reads % / %', v_status, v_ret;
  END IF;

  SELECT status, retired_fils INTO v_status, v_ret
  FROM settlements WHERE id = 'aa000001-0000-0000-0000-000000000002';
  IF v_status IS DISTINCT FROM 'received' OR v_ret IS DISTINCT FROM 10000 THEN
    RAISE EXCEPTION 'the second card day reads % / %', v_status, v_ret;
  END IF;

  -- 25,000 payout covers days 1-2 and 5,000 of day 3; the 3,000 processing fee
  -- then takes day 3 to 8,000. Still short of 10,000, so it stays pending.
  SELECT status, retired_fils INTO v_status, v_ret
  FROM settlements WHERE id = 'aa000001-0000-0000-0000-000000000003';
  IF v_status IS DISTINCT FROM 'pending' OR v_ret IS DISTINCT FROM 8000 THEN
    RAISE EXCEPTION 'the part-paid card day reads % / %', v_status, v_ret;
  END IF;

  SELECT status, retired_fils INTO v_status, v_ret
  FROM settlements WHERE id = 'aa000001-0000-0000-0000-000000000004';
  IF v_status IS DISTINCT FROM 'pending' OR v_ret IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'the unpaid card day reads % / %', v_status, v_ret;
  END IF;
  RAISE NOTICE 'ok  receipts retired the oldest days and split the one they ran out on';

  -- ---- 2. a retired day is dated by the receipt, not by the migration ----
  SELECT received_on INTO v_recv
  FROM settlements WHERE id = 'aa000001-0000-0000-0000-000000000001';
  IF v_recv IS DISTINCT FROM DATE '2026-09-10' THEN
    RAISE EXCEPTION 'a backfilled day is dated % rather than by its payout', v_recv;
  END IF;
  RAISE NOTICE 'ok  a backfilled day carries the date its money arrived';

  -- ---- 3. the card receivable is unchanged -------------------------------
  -- The pooled figure was `pending expected − payouts − commissions`. Card
  -- accrues gross and its processing fee retires, so the per-day sum must land
  -- on exactly the same number: the backfill redistributed the money, it did
  -- not create or destroy any.
  SELECT sum(expected_fils - retired_fils) INTO v_owed
  FROM settlements WHERE channel = 'card';
  IF v_owed IS DISTINCT FROM 12000 THEN
    RAISE EXCEPTION 'card owed % per day against 12000 pooled', v_owed;
  END IF;
  RAISE NOTICE 'ok  the card receivable survives the reconstruction to the fil';

  -- ---- 4. the delivery receivable is CORRECTED, and knowingly ------------
  -- This one deliberately does not match the old pooled figure. A delivery day
  -- accrues NET of its per-order commission, so the pooled formula subtracted
  -- that commission a second time and reported 4,200 owed when 7,100 was owed.
  -- 2,900 of receivable had been written off against a deduction that had
  -- already happened.
  --
  -- In production this is 236,392 fils across Talabat and Beanz — the same
  -- 236,392 that B4-2 found was reducing no month's profit. One typing decision
  -- settles both, and it cannot be had both ways: a charge the owner types as a
  -- subscription reduces profit AND retires the receivable, and one left as a
  -- per-order commission does neither.
  SELECT sum(expected_fils - retired_fils) INTO v_owed
  FROM settlements WHERE channel = 'delivery' AND platform = 'FixturePlat';
  IF v_owed IS DISTINCT FROM 7100 THEN
    RAISE EXCEPTION 'delivery owed % where the net accrual says 7100', v_owed;
  END IF;

  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_payment_id = 'bb000002-0000-0000-0000-000000000002';
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'a per-order commission retired a day it is already inside';
  END IF;
  RAISE NOTICE 'ok  a net accrual is not reduced twice by its own commission';

  -- ---- 5. the one legacy confirmed day keeps its figure ------------------
  SELECT status, retired_fils INTO v_status, v_ret
  FROM settlements WHERE id = 'aa000003-0000-0000-0000-000000000001';
  IF v_status IS DISTINCT FROM 'received' OR v_ret IS DISTINCT FROM 5000 THEN
    RAISE EXCEPTION 'the legacy confirmed day reads % / %', v_status, v_ret;
  END IF;
  RAISE NOTICE 'ok  actual_fils became retired_fils and the day stayed settled';

  -- ---- 6. money no day was waiting for is not absorbed ------------------
  -- The 9,000 BenefitPay payout has no pending accrual to meet: the only
  -- BenefitPay day was already settled. It must have retired nothing rather
  -- than reach into another channel or re-retire a settled day.
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_payment_id = 'bb000003-0000-0000-0000-000000000001';
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'an unmatched payout was allocated to % day(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  a payout with no day waiting for it stays unallocated';

  -- ---- 7. every allocation is backed by a receipt and a day -------------
  -- The invariant the whole table rests on: allocations never exceed either
  -- side. A single over-allocation would mean a day reporting money that never
  -- arrived.
  SELECT count(*) INTO v_n FROM (
    SELECT settlement_id FROM settlement_allocations
    GROUP BY settlement_id
    HAVING sum(amount_fils) > (
      SELECT expected_fils FROM settlements s
      WHERE s.id = settlement_allocations.settlement_id)
  ) over_allocated;
  IF v_n <> 0 THEN
    RAISE EXCEPTION '% day(s) have more allocated than they ever accrued', v_n;
  END IF;

  SELECT count(*) INTO v_n FROM (
    SELECT settlement_payment_id FROM settlement_allocations
    GROUP BY settlement_payment_id
    HAVING sum(amount_fils) > (
      SELECT amount_fils FROM settlement_payments p
      WHERE p.id = settlement_allocations.settlement_payment_id)
  ) over_spent;
  IF v_n <> 0 THEN
    RAISE EXCEPTION '% receipt(s) allocated more than they were worth', v_n;
  END IF;

  -- And retired_fils agrees with the allocation rows for every day.
  SELECT count(*) INTO v_n FROM settlements s
  WHERE s.retired_fils IS DISTINCT FROM (
    SELECT COALESCE(sum(amount_fils), 0) FROM settlement_allocations a
    WHERE a.settlement_id = s.id)
    AND s.id <> 'aa000003-0000-0000-0000-000000000001';  -- legacy, pre-allocation
  IF v_n <> 0 THEN
    RAISE EXCEPTION '% day(s) have a retired total no allocation explains', v_n;
  END IF;
  RAISE NOTICE 'ok  no day or receipt is over-allocated, and the sums agree';

  -- ---- 8. nothing posted money ------------------------------------------
  -- A reconstruction is a reclassification. If it had posted a cash movement it
  -- would have double-credited the bank, since every payout already posted one.
  SELECT count(*) INTO v_n FROM cash_movements
  WHERE source_type IN ('settlement_payout', 'settlement', 'settlement_reconcile');
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'the backfill posted % cash movement(s)', v_n;
  END IF;
  RAISE NOTICE 'ok  retiring a receivable moved no money';
END $$;

\echo 'settlement_allocations backfill: all assertions passed'
