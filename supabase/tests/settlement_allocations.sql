-- ============================================================================
-- 20260810_settlement_allocations — receipts retire the days they paid for
--
-- Run with:  scripts/dev-db.sh test
--
-- The case that motivated this: 560 of 561 settlements said `pending` while
-- 4.9 of the 5.56 million fils accrued had already arrived. Receipts went into
-- the pooled payment ledger and never touched the per-day accruals, so the
-- channel totals were right and every individual day was wrong — and an
-- outstanding receivable you cannot date is one you cannot chase.
--
-- These cases prove a receipt retires days oldest-first, splits the last day it
-- reaches, reports money it cannot place, refuses to retire a charge the
-- accrual already nets off, never reaches past its own date on its own, and
-- comes apart again exactly.
--
-- Shares the database with the other test files, so it cleans up after itself.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '33333333-3333-3333-3333-333333333333';
  v_d1     uuid;  -- 2026-10-01, expected 10000
  v_d2     uuid;  -- 2026-10-02, expected 10000
  v_d3     uuid;  -- 2026-10-03, expected 10000
  v_late   uuid;  -- 2026-11-20, expected 10000 — after every receipt here
  v_pay    uuid;
  v_pay2   uuid;
  v_fee    uuid;
  v_rem    bigint;
  v_n      integer;
  v_status text;
  v_ret    bigint;
  v_recv   date;
  v_msg    text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- Four accrued days.
  --
  -- On a dedicated delivery platform, not on `card`: allocation matches FIFO
  -- across every pending day of a channel, so a card test here would reach the
  -- days other files in this shared database have left pending, and did. A
  -- platform of its own is matched exactly, so these four days are the only
  -- ones these receipts can see.
  --
  -- The accruals are entered GROSS (no accrued_fee_fils), as card and BenefitPay
  -- days are, because that is what makes a kept fee part of what settles a day.
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'alloc-test 1', '2026-10-01', 10000, 10000, v_owner)
  RETURNING id INTO v_d1;
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'alloc-test 2', '2026-10-02', 10000, 10000, v_owner)
  RETURNING id INTO v_d2;
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'alloc-test 3', '2026-10-03', 10000, 10000, v_owner)
  RETURNING id INTO v_d3;
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'alloc-test late', '2026-11-20', 10000, 10000, v_owner)
  RETURNING id INTO v_late;

  -- ---- 1. a payout retires whole days, oldest first, splitting the last ----
  -- 25,000 against three 10,000 days: the first two go, the third is half paid.
  INSERT INTO settlement_payments
    (channel, platform, kind, amount_fils, received_on, created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'payout', 25000, '2026-10-05',
          v_owner)
  RETURNING id INTO v_pay;

  v_rem := allocate_settlement_payment(v_pay, NULL, v_owner);
  IF v_rem IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a payout inside the outstanding total left % unplaced', v_rem;
  END IF;

  SELECT status, retired_fils INTO v_status, v_ret FROM settlements WHERE id = v_d1;
  IF v_status IS DISTINCT FROM 'received' OR v_ret IS DISTINCT FROM 10000 THEN
    RAISE EXCEPTION 'the oldest day was not retired first (% / %)', v_status, v_ret;
  END IF;
  SELECT status, retired_fils INTO v_status, v_ret FROM settlements WHERE id = v_d3;
  IF v_status IS DISTINCT FROM 'pending' OR v_ret IS DISTINCT FROM 5000 THEN
    RAISE EXCEPTION 'the straddled day is not half retired (% / %)', v_status, v_ret;
  END IF;
  RAISE NOTICE 'ok  a payout retires oldest-first and splits the last day';

  -- ---- 2. the day is dated by the receipt that finished it, not by today ---
  SELECT received_on INTO v_recv FROM settlements WHERE id = v_d1;
  IF v_recv IS DISTINCT FROM DATE '2026-10-05' THEN
    RAISE EXCEPTION 'a retired day is dated % rather than by its receipt', v_recv;
  END IF;
  RAISE NOTICE 'ok  a retired day carries the date its money arrived';

  -- ---- 3. automatic matching does not reach past the receipt's own date ----
  -- 2026-11-20 is outstanding and older days are exhausted, but a payout
  -- received on 2026-10-06 cannot be paying for November.
  INSERT INTO settlement_payments
    (channel, platform, kind, amount_fils, received_on, created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'payout', 9000, '2026-10-06',
          v_owner)
  RETURNING id INTO v_pay2;

  v_rem := allocate_settlement_payment(v_pay2, NULL, v_owner);
  IF v_rem IS DISTINCT FROM 4000 THEN
    RAISE EXCEPTION 'expected 4000 unplaced (5000 of Oct 3 left), got %', v_rem;
  END IF;
  SELECT retired_fils INTO v_ret FROM settlements WHERE id = v_late;
  IF v_ret IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'an October payout reached forward into November';
  END IF;
  RAISE NOTICE 'ok  money that no accrued day was waiting for is reported, not absorbed';

  -- ---- 4. the owner can name the days, and that choice wins ---------------
  PERFORM unallocate_settlement_payment(v_pay2);
  v_rem := allocate_settlement_payment(v_pay2, ARRAY[v_late], v_owner);
  IF v_rem IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'an explicit allocation to a named day left % unplaced', v_rem;
  END IF;
  SELECT retired_fils, status INTO v_ret, v_status FROM settlements WHERE id = v_late;
  IF v_ret IS DISTINCT FROM 9000 OR v_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'the named day reads % / %', v_ret, v_status;
  END IF;
  RAISE NOTICE 'ok  an explicitly chosen day is honoured over the date cap';

  -- ---- 5. a card processing fee retires days; the accrual is gross --------
  -- 5000 left on Oct 3. The processor kept it, so the day is settled in full
  -- even though only 5000 of its 10000 ever arrived as cash.
  INSERT INTO settlement_payments
    (channel, platform, kind, fee_kind, amount_fils, period_from, period_to,
     created_by)
  VALUES ('delivery', 'AllocTestPlatform', 'commission', 'processing', 5000,
          '2026-10-01', '2026-10-31', v_owner)
  RETURNING id INTO v_fee;

  v_rem := allocate_settlement_payment(v_fee, NULL, v_owner);
  SELECT status, retired_fils INTO v_status, v_ret FROM settlements WHERE id = v_d3;
  IF v_status IS DISTINCT FROM 'received' OR v_ret IS DISTINCT FROM 10000 THEN
    RAISE EXCEPTION 'a kept processing fee did not settle the day (% / %)',
      v_status, v_ret;
  END IF;
  RAISE NOTICE 'ok  a fee the processor kept retires the gross it was kept from';

  -- ---- 6. a delivery per-order commission retires nothing -----------------
  -- The delivery accrual is already net of it. Allocating it would retire the
  -- same money twice — the receivable mirror of the double-count B4-2 closed.
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocOrderPlatform', 'alloc-test d', '2026-10-01', 7100,
          10000, v_owner);
  INSERT INTO settlement_payments
    (channel, platform, kind, fee_kind, amount_fils, period_from, period_to,
     created_by)
  VALUES ('delivery', 'AllocOrderPlatform', 'commission', 'order_commission',
          2900, '2026-10-01', '2026-10-31', v_owner)
  RETURNING id INTO v_fee;

  v_rem := allocate_settlement_payment(v_fee, NULL, v_owner);
  IF v_rem IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a per-order commission reported % unplaced; it retires nothing', v_rem;
  END IF;
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_payment_id = v_fee;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'a per-order commission retired a day it is already inside';
  END IF;
  RAISE NOTICE 'ok  a charge the accrual already nets off retires nothing';

  -- ---- 7. the predicate, including the NULL it has to get right ----------
  -- `fee_is_additional_to_accrual` is the same rule as `feeReachesPl` in
  -- src/lib/calculations/settlement-fees.ts, written twice because SQL cannot
  -- call TypeScript. These rows are the contract between them; the TypeScript
  -- side asserts the identical table.
  --
  -- An untyped charge answers false. It cannot be told from a per-order
  -- commission, so the receivable is left looking larger than it is: the
  -- direction where the owner chases it and learns the truth, rather than the
  -- one where money quietly disappears. (20260809 also forbids storing one.)
  IF fee_is_additional_to_accrual('delivery', 'order_commission') THEN
    RAISE EXCEPTION 'a delivery per-order commission must not retire twice';
  END IF;
  IF NOT fee_is_additional_to_accrual('delivery', 'subscription') THEN
    RAISE EXCEPTION 'a delivery subscription is additional to the accrual';
  END IF;
  IF NOT fee_is_additional_to_accrual('card', 'order_commission') THEN
    RAISE EXCEPTION 'card accrues gross, so its commission is additional';
  END IF;
  IF NOT fee_is_additional_to_accrual('card', 'processing') THEN
    RAISE EXCEPTION 'a card processing fee is additional to the accrual';
  END IF;
  IF fee_is_additional_to_accrual('delivery', NULL) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'an untyped charge must answer false, not null';
  END IF;
  IF fee_is_additional_to_accrual('card', NULL) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'an untyped charge must answer false, not null';
  END IF;
  RAISE NOTICE 'ok  only charges additional to the accrual retire a receivable';
END $$;

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '33333333-3333-3333-3333-333333333333';
  v_d1     uuid;
  v_d2     uuid;
  v_pay    uuid;
  v_pay2   uuid;
  v_mov    uuid;
  v_rem    bigint;
  v_n      integer;
  v_status text;
  v_ret    bigint;
  v_recv   date;
  v_msg    text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocUndoPlatform', 'alloc-undo 1', '2026-10-01', 10000, 10000, v_owner)
  RETURNING id INTO v_d1;
  INSERT INTO settlements
    (channel, platform, period_label, sales_date, expected_fils, gross_fils,
     created_by)
  VALUES ('delivery', 'AllocUndoPlatform', 'alloc-undo 2', '2026-10-02', 10000, 10000, v_owner)
  RETURNING id INTO v_d2;

  -- ---- 8. re-allocating without undoing first is refused ------------------
  INSERT INTO settlement_payments
    (channel, platform, kind, amount_fils, received_on, created_by)
  VALUES ('delivery', 'AllocUndoPlatform', 'payout', 15000, '2026-10-05',
          v_owner)
  RETURNING id INTO v_pay;
  PERFORM allocate_settlement_payment(v_pay, NULL, v_owner);

  BEGIN
    PERFORM allocate_settlement_payment(v_pay, NULL, v_owner);
    RAISE EXCEPTION 'a receipt was allocated twice';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg = 'a receipt was allocated twice' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  a receipt cannot be allocated twice';

  -- ---- 9. undoing restores pending and clears the receipt date -----------
  PERFORM unallocate_settlement_payment(v_pay);
  SELECT status, retired_fils, received_on INTO v_status, v_ret, v_recv
  FROM settlements WHERE id = v_d1;
  IF v_status IS DISTINCT FROM 'pending' OR v_ret IS DISTINCT FROM 0
     OR v_recv IS NOT NULL THEN
    RAISE EXCEPTION 'undoing left the day at % / % / %', v_status, v_ret, v_recv;
  END IF;
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_payment_id = v_pay;
  IF v_n <> 0 THEN RAISE EXCEPTION 'allocation rows survived the undo'; END IF;
  RAISE NOTICE 'ok  undoing an allocation restores the day exactly';

  -- ---- 10. two receipts on one day: removing one leaves the other --------
  -- FIFO, so 15000 covers the first day and half the second.
  PERFORM allocate_settlement_payment(v_pay, NULL, v_owner);
  INSERT INTO settlement_payments
    (channel, platform, kind, amount_fils, received_on, created_by)
  VALUES ('delivery', 'AllocUndoPlatform', 'payout', 5000, '2026-10-06',
          v_owner)
  RETURNING id INTO v_pay2;
  PERFORM allocate_settlement_payment(v_pay2, NULL, v_owner);         -- finishes d2

  SELECT status INTO v_status FROM settlements WHERE id = v_d2;
  IF v_status IS DISTINCT FROM 'received' THEN
    RAISE EXCEPTION 'two receipts together did not settle the day (%)', v_status;
  END IF;

  PERFORM unallocate_settlement_payment(v_pay2);
  SELECT status, retired_fils INTO v_status, v_ret FROM settlements WHERE id = v_d2;
  IF v_status IS DISTINCT FROM 'pending' OR v_ret IS DISTINCT FROM 5000 THEN
    RAISE EXCEPTION 'removing the second receipt left % / %', v_status, v_ret;
  END IF;
  RAISE NOTICE 'ok  a day part-paid by two receipts tracks each one';

  -- ---- 11. deleting a receipt is one transaction (B0) --------------------
  -- Un-retire the days, reverse the bank cash-in, remove the entry. Half of
  -- this leaves either money in the bank nothing explains, or days marked
  -- received with nothing behind them.
  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
     source_type, source_id, created_by)
  VALUES ('in', 'Settlement payout — AllocUndoPlatform', 15000, 'Bank transfer',
          '2026-10-05', false, 'bank', 'settlement_payout', v_pay, v_owner)
  RETURNING id INTO v_mov;

  PERFORM delete_settlement_payment(v_pay);

  SELECT count(*) INTO v_n FROM settlement_payments WHERE id = v_pay;
  IF v_n <> 0 THEN RAISE EXCEPTION 'the entry survived its delete'; END IF;
  SELECT count(*) INTO v_n FROM cash_movements WHERE id = v_mov;
  IF v_n <> 0 THEN RAISE EXCEPTION 'the bank cash-in was not reversed'; END IF;
  SELECT count(*) INTO v_n FROM settlement_allocations
  WHERE settlement_payment_id = v_pay;
  IF v_n <> 0 THEN RAISE EXCEPTION 'allocations survived the delete'; END IF;
  SELECT status, retired_fils INTO v_status, v_ret FROM settlements WHERE id = v_d1;
  IF v_status IS DISTINCT FROM 'pending' OR v_ret IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'the day was left retired by a deleted receipt (% / %)',
      v_status, v_ret;
  END IF;
  RAISE NOTICE 'ok  deleting a receipt un-retires its days and reverses its money';

  -- ---- 12. a day money has arrived against cannot be deleted ------------
  PERFORM allocate_settlement_payment(v_pay2, ARRAY[v_d1], v_owner);
  BEGIN
    PERFORM delete_settlement(v_d1);
    RAISE EXCEPTION 'an allocated day was deleted';
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg = 'an allocated day was deleted' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'ok  an accrued day with money against it refuses to be deleted';

  -- ---- 13. deleting an unallocated day reverses its legacy movement -----
  -- The retired confirm path posted a per-settlement bank cash-in and
  -- `removeSettlement` deleted the row without it, leaving the money behind.
  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
     source_type, source_id, created_by)
  VALUES ('in', 'Settlement received — AllocUndoPlatform', 10000, 'Bank transfer',
          '2026-10-02', false, 'bank', 'settlement', v_d2, v_owner)
  RETURNING id INTO v_mov;

  PERFORM unallocate_settlement_payment(v_pay2);
  PERFORM delete_settlement(v_d2);

  SELECT count(*) INTO v_n FROM cash_movements WHERE id = v_mov;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'deleting a day left its bank cash-in behind';
  END IF;
  RAISE NOTICE 'ok  deleting a day reverses the money it had posted';

  -- ---- 14. the stored status cannot contradict the sum -------------------
  BEGIN
    UPDATE settlements SET status = 'received' WHERE id = v_d1;
    RAISE EXCEPTION 'a day was marked received without being retired';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  RAISE NOTICE 'ok  a day cannot say received while its retired total says otherwise';

END $$;

-- ---- 15. a worker cannot retire a receivable -----------------------------
-- Under a real role switch, not just a changed JWT claim: the suite runs as a
-- superuser, which bypasses RLS, so a claim on its own would prove nothing.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_pay    uuid;
  v_ok     boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  INSERT INTO settlement_payments
    (channel, platform, kind, amount_fils, received_on, note, created_by)
  VALUES ('delivery', 'AllocRlsPlatform', 'payout', 1000, '2026-10-07',
          'alloc-rls', v_worker)
  RETURNING id INTO v_pay;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.allocate_settlement_payment(v_pay, NULL, v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker was able to retire a receivable';
  END IF;
  RAISE NOTICE 'ok  a worker cannot retire a receivable (RLS still applies)';

  -- ---- 16. the functions are not callable by just anyone -----------------
  IF has_function_privilege('public',
       'public.allocate_settlement_payment(uuid, uuid[], uuid)', 'execute') THEN
    RAISE EXCEPTION 'allocate_settlement_payment is executable by PUBLIC';
  END IF;
  IF NOT has_function_privilege('authenticated',
       'public.allocate_settlement_payment(uuid, uuid[], uuid)', 'execute') THEN
    RAISE EXCEPTION 'a signed-in owner cannot call allocate_settlement_payment';
  END IF;
  IF has_function_privilege('public',
       'public.delete_settlement_payment(uuid)', 'execute') THEN
    RAISE EXCEPTION 'delete_settlement_payment is executable by PUBLIC';
  END IF;
  RAISE NOTICE 'ok  the allocation functions are granted, not public';
END $$;

-- Cleanup is done outside the block so a failure above still leaves the
-- database usable for the next file: these tests share one cluster.
DELETE FROM settlement_allocations WHERE settlement_id IN (
  SELECT id FROM settlements WHERE period_label LIKE 'alloc-%');
DELETE FROM cash_movements WHERE reason LIKE 'Settlement %'
  AND occurred_on BETWEEN '2026-10-01' AND '2026-10-10';
DELETE FROM settlement_payments WHERE platform LIKE 'Alloc%Platform';
DELETE FROM settlement_payments
  WHERE received_on IN ('2026-10-05', '2026-10-06', '2026-10-07')
    AND kind = 'payout';
DELETE FROM settlement_payments
  WHERE period_from = '2026-10-01' AND period_to = '2026-10-31'
    AND fee_kind = 'processing';
DELETE FROM settlements WHERE period_label LIKE 'alloc-%';
DELETE FROM delivery_platforms WHERE name LIKE 'Alloc%Platform';

\echo 'settlement_allocations.sql: all cases passed'
