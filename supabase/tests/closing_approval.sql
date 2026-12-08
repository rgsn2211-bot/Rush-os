-- Approving a day's closing is one transaction (B0 / EOD approval).
--
-- Run with:  scripts/dev-db.sh test
--
-- Approval used to be up to eight separate writes: the reconciliation, the
-- status, the register cash-in, and a settlement for card, for BenefitPay and
-- for each delivery platform. A failure part-way through left a day approved
-- with its cash in the register and part of what it is owed never recorded —
-- money booked as received against nothing owed.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_id     uuid;
  v_n      int;
  v_reg    bigint;
  v_ok     boolean := false;
  v_setts  jsonb := '[
    {"channel":"card","platform":null,"expected_fils":30000,
     "accrued_fee_fils":null,"gross_fils":30000},
    {"channel":"benefitpay","platform":null,"expected_fils":10000,
     "accrued_fee_fils":null,"gross_fils":10000},
    {"channel":"delivery","platform":"Talabat","expected_fils":7500,
     "accrued_fee_fils":2500,"gross_fils":10000}
  ]'::jsonb;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_owner, 'owner@example.test'), (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  INSERT INTO daily_closings
    (report_date, cash_sales_fils, card_sales_fils, benefitpay_sales_fils,
     delivery_sales_fils, net_sales_fils, cash_counted_fils,
     cash_expected_fils, cash_variance_fils, status, created_by)
  VALUES ('2026-10-01', 20000, 30000, 10000, 10000, 70000, 20000, 20000, 0,
          'needs_review', v_worker)
  RETURNING id INTO v_id;

  -- ---- 1. everything lands together ---------------------------------------
  PERFORM public.approve_daily_closing(v_id, 20000, 0, 20000, v_setts, v_owner);

  IF (SELECT status FROM daily_closings WHERE id = v_id) IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'the closing was not approved';
  END IF;
  IF (SELECT reviewed_by FROM daily_closings WHERE id = v_id) IS DISTINCT FROM v_owner THEN
    RAISE EXCEPTION 'the reviewer was not recorded';
  END IF;

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'daily_closing' AND source_id = v_id;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'expected one register cash-in, found %', v_n;
  END IF;

  SELECT count(*) INTO v_n FROM settlements WHERE source_closing_id = v_id;
  IF v_n IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'expected three settlements, found %', v_n;
  END IF;
  RAISE NOTICE 'ok  one call approved the day, posted the cash and all 3 owings';

  -- ---- 2. the cash went into the register, dated the business day ----------
  -- Checked on the movement itself: these test files share one database, so an
  -- assertion on the account's whole balance would depend on which other file
  -- ran first.
  SELECT amount_fils INTO v_reg FROM cash_movements WHERE source_id = v_id;
  IF v_reg IS DISTINCT FROM 20000 THEN
    RAISE EXCEPTION 'the cash-in is %, expected 20000', v_reg;
  END IF;
  IF (SELECT direction FROM cash_movements WHERE source_id = v_id) IS DISTINCT FROM 'in'
     OR (SELECT account FROM cash_movements WHERE source_id = v_id)
        IS DISTINCT FROM 'register' THEN
    RAISE EXCEPTION 'cash sales did not go IN to the register';
  END IF;
  IF (SELECT affects_pl FROM cash_movements WHERE source_id = v_id) THEN
    -- Revenue is recognised by the closing, not by the cash movement; flagging
    -- it here would count the day's takings twice in the P&L.
    RAISE EXCEPTION 'the cash-in was flagged as a P&L event';
  END IF;
  IF (SELECT occurred_on FROM cash_movements
       WHERE source_id = v_id) IS DISTINCT FROM DATE '2026-10-01' THEN
    RAISE EXCEPTION 'the cash-in was not dated the day it belongs to';
  END IF;
  RAISE NOTICE 'ok  cash sales land in the register on the business date';

  -- ---- 3. a day cannot be approved twice ----------------------------------
  -- The status check happens while the row is locked, so two approvals racing
  -- cannot both pass it and both post the money.
  BEGIN
    PERFORM public.approve_daily_closing(v_id, 20000, 0, 20000, v_setts,
                                         v_owner);
    RAISE EXCEPTION 'a closing was approved twice';
  EXCEPTION WHEN raise_exception THEN
    IF sqlerrm NOT LIKE '%not pending review%' THEN RAISE; END IF;
  END;

  SELECT count(*) INTO v_n FROM settlements WHERE source_closing_id = v_id;
  IF v_n IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'the second approval duplicated settlements (% rows)', v_n;
  END IF;
  RAISE NOTICE 'ok  a second approval is refused and duplicates nothing';

  -- ---- 4. zero cash sales posts no movement -------------------------------
  INSERT INTO daily_closings
    (report_date, cash_sales_fils, card_sales_fils, net_sales_fils,
     cash_counted_fils, cash_expected_fils, cash_variance_fils, status,
     created_by)
  VALUES ('2026-10-02', 0, 5000, 5000, NULL, 0, NULL, 'needs_review', v_worker)
  RETURNING id INTO v_id;

  PERFORM public.approve_daily_closing(v_id, 0, NULL, 0,
    '[{"channel":"card","platform":null,"expected_fils":5000,
       "accrued_fee_fils":null,"gross_fils":5000}]'::jsonb, v_owner);

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'daily_closing' AND source_id = v_id;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a zero cash-sales day posted a movement';
  END IF;
  -- And an uncounted drawer keeps its null variance through approval.
  IF (SELECT cash_variance_fils FROM daily_closings WHERE id = v_id)
     IS NOT NULL THEN
    RAISE EXCEPTION 'approval invented a variance for an uncounted drawer';
  END IF;
  RAISE NOTICE 'ok  no cash sales posts no movement; a null count stays null';

  -- ---- 5. a missing closing is reported, not silently created -------------
  v_ok := false;
  BEGIN
    PERFORM public.approve_daily_closing(gen_random_uuid(), 0, 0, 0, '[]'::jsonb,
                                         v_owner);
  EXCEPTION WHEN raise_exception THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'approving a non-existent closing succeeded';
  END IF;
  RAISE NOTICE 'ok  a missing closing is reported';
END $$;

-- ---- 6. a failure part-way through leaves NOTHING ---------------------------
-- A trigger raises on the third settlement. By then the status is approved, the
-- cash-in is posted and two settlements are written — the state that used to
-- survive.
CREATE OR REPLACE FUNCTION public.t_break_third_settlement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.platform = 'Keeta' THEN
    RAISE EXCEPTION 'settlement insert failed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER t_break_third_settlement
  BEFORE INSERT ON settlements
  FOR EACH ROW EXECUTE FUNCTION public.t_break_third_settlement();

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_id     uuid;
  v_reg_before bigint;
  v_reg_after  bigint;
  v_ok     boolean := false;
BEGIN
  SELECT coalesce(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_reg_before FROM cash_movements WHERE account = 'register';

  INSERT INTO daily_closings
    (report_date, cash_sales_fils, card_sales_fils, delivery_sales_fils,
     net_sales_fils, cash_counted_fils, cash_expected_fils,
     cash_variance_fils, status, created_by)
  VALUES ('2026-10-03', 15000, 5000, 10000, 30000, 15000, 15000, 0,
          'needs_review', v_worker)
  RETURNING id INTO v_id;

  BEGIN
    PERFORM public.approve_daily_closing(v_id, 15000, 0, 15000, '[
      {"channel":"card","platform":null,"expected_fils":5000,
       "accrued_fee_fils":null,"gross_fils":5000},
      {"channel":"delivery","platform":"Talabat","expected_fils":7500,
       "accrued_fee_fils":2500,"gross_fils":10000},
      {"channel":"delivery","platform":"Keeta","expected_fils":9000,
       "accrued_fee_fils":1000,"gross_fils":10000}
    ]'::jsonb, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'the broken approval reported success';
  END IF;

  -- The day is still pending, no cash moved, and not one settlement was left.
  IF (SELECT status FROM daily_closings WHERE id = v_id) IS DISTINCT FROM 'needs_review' THEN
    RAISE EXCEPTION 'the day was left approved after a failed approval';
  END IF;
  IF EXISTS (SELECT 1 FROM settlements WHERE source_closing_id = v_id) THEN
    RAISE EXCEPTION 'a partial set of settlements survived';
  END IF;
  IF EXISTS (SELECT 1 FROM cash_movements
              WHERE source_type = 'daily_closing' AND source_id = v_id) THEN
    RAISE EXCEPTION 'the register cash-in survived a failed approval';
  END IF;

  SELECT coalesce(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_reg_after FROM cash_movements WHERE account = 'register';
  IF v_reg_after IS DISTINCT FROM v_reg_before THEN
    RAISE EXCEPTION 'the register moved: % then %', v_reg_before, v_reg_after;
  END IF;
  RAISE NOTICE 'ok  a failure at the third settlement left zero partial state';
END $$;

DROP TRIGGER t_break_third_settlement ON settlements;
DROP FUNCTION public.t_break_third_settlement();

-- ---- 7. editing an approved day is atomic too -------------------------------
DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_id    uuid;
  v_n     int;
  v_ok    boolean := false;
BEGIN
  SELECT id INTO v_id FROM daily_closings
   WHERE report_date = '2026-10-01';

  -- Correct the card figure and re-post.
  PERFORM public.update_daily_closing_with_effects(
    v_id,
    jsonb_build_object(
      'total_orders', 10, 'discount_fils', 0,
      'cash_sales_fils', 25000, 'cash_orders', 5,
      'card_sales_fils', 20000, 'card_orders', 4,
      'benefitpay_sales_fils', 0, 'benefitpay_orders', 0,
      'delivery_sales_fils', 0, 'net_sales_fils', 45000,
      'cash_counted_fils', 25000, 'notes', 'corrected'),
    25000, 0, '[]'::jsonb, true, 25000,
    '[{"channel":"card","platform":null,"expected_fils":20000,
       "accrued_fee_fils":null,"gross_fils":20000}]'::jsonb,
    v_owner);

  -- The old three settlements are gone, replaced by one.
  SELECT count(*) INTO v_n FROM settlements WHERE source_closing_id = v_id;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'the edit left % settlements, expected 1', v_n;
  END IF;
  IF (SELECT amount_fils FROM cash_movements
       WHERE source_type = 'daily_closing' AND source_id = v_id)
       IS DISTINCT FROM 25000 THEN
    RAISE EXCEPTION 'the register cash-in did not follow the edited figure';
  END IF;
  RAISE NOTICE 'ok  an edit replaces the day''s money effects in one step';

  -- ---- 8. a reconciled day refuses to be edited ---------------------------
  -- The settlement has been received into the bank; rewriting the day would
  -- leave that bank credit pointing at a settlement that no longer exists.
  UPDATE settlements SET status = 'received', retired_fils = 20000
   WHERE source_closing_id = v_id;

  BEGIN
    PERFORM public.update_daily_closing_with_effects(
      v_id, jsonb_build_object(
        'total_orders', 1, 'discount_fils', 0,
        'cash_sales_fils', 0, 'cash_orders', 0,
        'card_sales_fils', 1000, 'card_orders', 1,
        'benefitpay_sales_fils', 0, 'benefitpay_orders', 0,
        'delivery_sales_fils', 0, 'net_sales_fils', 1000,
        'cash_counted_fils', 0, 'notes', null),
      0, 0, '[]'::jsonb, true, 0, '[]'::jsonb, v_owner);
    RAISE EXCEPTION 'a reconciled day was edited';
  EXCEPTION WHEN raise_exception THEN
    IF sqlerrm NOT LIKE '%already been reconciled%' THEN RAISE; END IF;
  END;

  IF (SELECT card_sales_fils FROM daily_closings WHERE id = v_id) IS DISTINCT FROM 20000 THEN
    RAISE EXCEPTION 'the refused edit changed the figures anyway';
  END IF;
  SELECT count(*) INTO v_n FROM settlements WHERE source_closing_id = v_id;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'the refused edit touched the settlements';
  END IF;
  RAISE NOTICE 'ok  a day whose money is reconciled cannot be rewritten';
  v_ok := true;
  IF NOT v_ok THEN RAISE EXCEPTION 'unreachable'; END IF;
END $$;

-- ---- 9. RLS: a worker cannot approve a day ----------------------------------
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_id     uuid;
  v_ok     boolean := false;
BEGIN
  SELECT id INTO v_id FROM daily_closings WHERE status = 'needs_review' LIMIT 1;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.approve_daily_closing(v_id, 0, NULL, 0, '[]'::jsonb,
                                         v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  EXECUTE 'set local role none';

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker approved a closing';
  END IF;
  RAISE NOTICE 'ok  a worker cannot approve a closing (RLS still applies)';
END $$;

-- ---- 10. the internal poster is not a back door for a worker -----------------
-- post_closing_effects skips both guards its callers apply: the status check and
-- the refusal to rewrite a reconciled day. This case used to assert that the
-- migration's `REVOKE EXECUTE ... FROM PUBLIC` made it uncallable. That was
-- wrong, and passed only because the dev cluster was a plain Postgres:
--
--   * On Supabase the project sets `ALTER DEFAULT PRIVILEGES IN SCHEMA public
--     GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role`, so
--     every new function is handed explicit grants at creation and revoking
--     PUBLIC leaves them standing. In production `authenticated` has always
--     held EXECUTE on this function. supabase/dev-shim.sql now reproduces that,
--     so this cluster answers the way production does.
--   * Worse, the revoke could not have held anyway: approve_daily_closing is
--     caller-rights, not SECURITY DEFINER, so Postgres checks EXECUTE on the
--     nested call against the CALLER. A revoke that actually bit would break
--     every EOD approval. See supabase/tests/function_privileges.sql, which
--     asserts that invariant over the whole schema.
--
-- So what is asserted is the control that really operates: RLS. A worker
-- calling the poster directly writes nothing, because cash_movements and
-- settlements are owner-only with USING AND WITH CHECK. An owner calling it
-- directly would indeed skip the guards — they are trusted and can already
-- write those tables by hand, so the guards are there to protect them from a
-- mistake, not from themselves.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_cash0  int;
  v_cash1  int;
  v_sett0  int;
  v_sett1  int;
BEGIN
  IF NOT has_function_privilege('authenticated',
       'public.approve_daily_closing(uuid, bigint, bigint, bigint, jsonb, uuid)',
       'EXECUTE') THEN
    RAISE EXCEPTION 'the owner cannot approve a closing at all';
  END IF;
  IF NOT has_function_privilege('authenticated',
       'public.post_closing_effects(uuid, date, bigint, jsonb, uuid)',
       'EXECUTE') THEN
    RAISE EXCEPTION
      'approve_daily_closing calls post_closing_effects as the caller, so a '
      'session that cannot execute it cannot approve a closing at all';
  END IF;

  SELECT count(*) INTO v_cash0 FROM cash_movements;
  SELECT count(*) INTO v_sett0 FROM settlements;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.post_closing_effects(
      gen_random_uuid(), DATE '2026-07-05', 50000,
      jsonb_build_array(jsonb_build_object(
        'channel', 'card', 'platform', NULL, 'expected_fils', 50000,
        'accrued_fee_fils', 0, 'sales_date', '2026-07-05',
        'gross_fils', 50000)),
      v_worker);
  EXCEPTION WHEN OTHERS THEN
    NULL;   -- refused or no-op; either way the assertion below is the point
  END;
  EXECUTE 'set local role none';

  SELECT count(*) INTO v_cash1 FROM cash_movements;
  SELECT count(*) INTO v_sett1 FROM settlements;

  IF v_cash1 <> v_cash0 THEN
    RAISE EXCEPTION 'a worker posted cash through post_closing_effects: % -> %',
      v_cash0, v_cash1;
  END IF;
  IF v_sett1 <> v_sett0 THEN
    RAISE EXCEPTION
      'a worker created settlements through post_closing_effects: % -> %',
      v_sett0, v_sett1;
  END IF;
  RAISE NOTICE 'ok  the entry points are callable and the poster writes '
               'nothing for a worker';
END $$;

\echo 'closing_approval.sql: all cases passed'
