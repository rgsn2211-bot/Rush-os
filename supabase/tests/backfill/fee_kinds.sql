-- Assertions for 20260809_platform_fee_kinds's data backfill.
--
-- Run with:  scripts/dev-db.sh backfill
--
-- What the backfill must do: read the owner's own words and type each charge,
-- so the P&L rule can stop being about the channel. What it must NOT do: move
-- a closed month. Where a delivery charge is genuinely ambiguous it stays
-- `order_commission`, which keeps today's figure exactly — the owner re-types
-- the ones that were really subscriptions.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_kind text;
  v_n    int;
BEGIN
  -- ---- the preset labels ---------------------------------------------------
  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000001';
  IF v_kind IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION '"Processing fee" became %', v_kind;
  END IF;

  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000002';
  IF v_kind IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION '"Bank charge" became %', v_kind;
  END IF;

  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000003';
  IF v_kind IS DISTINCT FROM 'order_commission' THEN
    RAISE EXCEPTION '"Commission" became %', v_kind;
  END IF;

  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000004';
  IF v_kind IS DISTINCT FROM 'order_commission' THEN
    RAISE EXCEPTION '"Fixed fee" became %', v_kind;
  END IF;

  -- BenefitPay's preset was the bare word "Fee". The rail has no accrual, so
  -- whatever it was it belongs in the P&L.
  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000005';
  IF v_kind IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION 'the BenefitPay "Fee" became %', v_kind;
  END IF;
  RAISE NOTICE 'ok  the preset labels were read';

  -- ---- the owner's own wording, which is where the invisible money was ----
  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000006';
  IF v_kind IS DISTINCT FROM 'subscription' THEN
    RAISE EXCEPTION 'the 25 BHD monthly subscription became %', v_kind;
  END IF;

  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000007';
  IF v_kind IS DISTINCT FROM 'marketing' THEN
    RAISE EXCEPTION 'the promoted listing fee became %', v_kind;
  END IF;

  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000008';
  IF v_kind IS DISTINCT FROM 'promo_funded' THEN
    RAISE EXCEPTION 'the funded discount became %', v_kind;
  END IF;
  RAISE NOTICE 'ok  subscription, marketing and funded discounts were found';

  -- ---- no label --------------------------------------------------------
  -- An unlabelled DELIVERY charge is ambiguous: it may be the per-order
  -- commission that is already accrued. Left as order_commission, so this
  -- migration does not move a month's profit on a guess.
  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-000000000009';
  IF v_kind IS DISTINCT FROM 'order_commission' THEN
    RAISE EXCEPTION 'an unlabelled delivery charge became % — the migration '
      'guessed, and moved a closed month', v_kind;
  END IF;

  -- An unlabelled CARD charge is not ambiguous: card has no accrual.
  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-00000000000a';
  IF v_kind IS DISTINCT FROM 'processing' THEN
    RAISE EXCEPTION 'an unlabelled card charge became %', v_kind;
  END IF;
  RAISE NOTICE 'ok  an ambiguous delivery charge is left where it was';

  -- ---- a payout is not a charge ------------------------------------------
  SELECT fee_kind INTO v_kind FROM settlement_payments
   WHERE id = 'e1000000-0000-0000-0000-00000000000b';
  IF v_kind IS NOT NULL THEN
    RAISE EXCEPTION 'a payout was typed as a charge (%)', v_kind;
  END IF;

  -- Nothing is left untyped, so nothing silently stops reducing profit.
  SELECT count(*) INTO v_n FROM settlement_payments
   WHERE kind = 'commission' AND fee_kind IS NULL;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% charge(s) are still untyped', v_n;
  END IF;
  RAISE NOTICE 'ok  payouts stay untyped and every charge is typed';

  -- ---- the constraint holds for new rows ---------------------------------
  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, period_from, period_to, created_by)
    VALUES ('card', 'commission', 100, '2026-12-01', '2026-12-31',
            '22222222-2222-2222-2222-222222222222');
    RAISE EXCEPTION 'an untyped charge was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, period_from, period_to, fee_kind, created_by)
    VALUES ('card', 'commission', 100, '2026-12-01', '2026-12-31', 'rebate',
            '22222222-2222-2222-2222-222222222222');
    RAISE EXCEPTION 'an unknown fee kind was accepted';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, received_on, fee_kind, created_by)
    VALUES ('card', 'payout', 100, '2026-12-01', 'processing',
            '22222222-2222-2222-2222-222222222222');
    RAISE EXCEPTION 'a payout was allowed to carry a fee kind';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  RAISE NOTICE 'ok  the database refuses untyped, unknown and misplaced kinds';

  RAISE NOTICE 'fee_kinds backfill: all assertions passed';
END $$;
