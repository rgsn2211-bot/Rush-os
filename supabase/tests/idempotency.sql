-- The real unique indexes behind duplicate protection (B2-4).
--
-- Run with:  scripts/dev-db.sh test
--
-- The application's replay handling only works if the database actually refuses
-- a repeated key, and only if it does NOT refuse anything else. Both halves are
-- load-bearing, and the second one is the half that would have cost real money:
-- two card payouts of 24.565 BHD were recorded on 2026-11-24 and both were
-- genuine, so a constraint on amount + date + channel would have rejected one.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_key   text := '11111111-1111-4111-8111-111111111111';
  v_n     int;
  v_err   text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;

  -- ---- 1. identical payouts, different keys: both land ---------------------
  INSERT INTO settlement_payments
    (channel, kind, amount_fils, received_on, idempotency_key, created_by)
  VALUES
    ('card', 'payout', 24565, '2026-11-24',
     '11111111-1111-4111-8111-aaaaaaaaaaaa', v_owner),
    ('card', 'payout', 24565, '2026-11-24',
     '22222222-2222-4222-8222-bbbbbbbbbbbb', v_owner);

  SELECT count(*) INTO v_n FROM settlement_payments
   WHERE amount_fils = 24565 AND received_on = DATE '2026-11-24';
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'two genuine payouts of equal value did not both record (%)', v_n;
  END IF;
  RAISE NOTICE 'ok  two 24.565 payouts on the same day both recorded';

  -- ---- 2. identical payouts, NO key: both land -----------------------------
  INSERT INTO settlement_payments
    (channel, kind, amount_fils, received_on, created_by)
  VALUES ('card', 'payout', 24565, '2026-11-24', v_owner),
         ('card', 'payout', 24565, '2026-11-24', v_owner);

  SELECT count(*) INTO v_n FROM settlement_payments
   WHERE amount_fils = 24565 AND idempotency_key IS NULL;
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'the index is not partial: nulls collided (%)', v_n;
  END IF;
  RAISE NOTICE 'ok  the index is partial, so unkeyed payments never collide';

  -- ---- 3. the same key twice is refused ------------------------------------
  INSERT INTO settlement_payments
    (channel, kind, amount_fils, received_on, idempotency_key, created_by)
  VALUES ('card', 'payout', 1000, '2026-11-25', v_key, v_owner);
  BEGIN
    INSERT INTO settlement_payments
      (channel, kind, amount_fils, received_on, idempotency_key, created_by)
    VALUES ('card', 'payout', 1000, '2026-11-25', v_key, v_owner);
    RAISE EXCEPTION 'a repeated idempotency key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
  RAISE NOTICE 'ok  a repeated key is refused by the database, not by the app';

  -- ---- 4. a reference is NOT unique ----------------------------------------
  -- Deliberate. The same bank reference can legitimately appear on a payout and
  -- its matching commission entry, and the owner may mistype one. The reference
  -- exists so the application can warn; enforcing it would re-create the very
  -- problem this migration avoids.
  -- The commission carries an invoice period, which 20260807_settlement_dates
  -- now requires of every commission entry: a fee with no dates belongs to no
  -- reporting period and so reduces no month's profit. It also carries a
  -- fee_kind, required by 20260809_platform_fee_kinds: an untyped charge cannot
  -- be told from a per-order commission, and the two are treated differently by
  -- the P&L. A card charge is the processor's cut.
  INSERT INTO settlement_payments
    (channel, kind, amount_fils, received_on, reference, created_by)
  VALUES ('card', 'payout', 5000, '2026-11-26', 'BNK-0001', v_owner);
  INSERT INTO settlement_payments
    (channel, kind, fee_kind, amount_fils, period_from, period_to, reference,
     created_by)
  VALUES ('card', 'commission', 'processing', 400, '2026-11-01', '2026-11-26',
          'BNK-0001', v_owner);
  SELECT count(*) INTO v_n FROM settlement_payments WHERE reference = 'BNK-0001';
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'reference is being enforced as unique; it must only advise';
  END IF;
  RAISE NOTICE 'ok  a reference advises and does not block';

  -- ---- 5. the same guarantees on expenses and cash-outs --------------------
  INSERT INTO expenses
    (recognised_on, method, account, total_fils, idempotency_key, created_by)
  VALUES ('2026-09-26', 'Cash', 'register', 99500, v_key, v_owner);
  BEGIN
    INSERT INTO expenses
      (recognised_on, method, account, total_fils, idempotency_key, created_by)
    VALUES ('2026-09-26', 'Cash', 'register', 99500, v_key, v_owner);
    RAISE EXCEPTION 'a repeated expense key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- ...while two genuinely separate expenses of the same shape both record.
  INSERT INTO expenses
    (recognised_on, method, account, total_fils, created_by)
  VALUES ('2026-09-26', 'Cash', 'register', 5000, v_owner),
         ('2026-09-26', 'Cash', 'register', 5000, v_owner);
  SELECT count(*) INTO v_n FROM expenses WHERE total_fils = 5000;
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'two separate expenses of equal value did not both record';
  END IF;

  INSERT INTO register_cash_outs
    (kind, amount_fils, reason, status, idempotency_key, created_by)
  VALUES ('withdrawal', 20000, 'sent boss benefit', 'needs_review', v_key,
          v_owner);
  BEGIN
    INSERT INTO register_cash_outs
      (kind, amount_fils, reason, status, idempotency_key, created_by)
    VALUES ('withdrawal', 20000, 'sent boss benefit', 'needs_review', v_key,
            v_owner);
    RAISE EXCEPTION 'a repeated cash-out key was accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
  RAISE NOTICE 'ok  expenses and cash-outs carry the same two guarantees';

  -- ---- 6. historical rows are untouched ------------------------------------
  -- Every row that existed before this migration has a NULL key and a NULL
  -- reference, and must stay valid under both indexes.
  IF EXISTS (
    SELECT 1 FROM expenses WHERE idempotency_key IS NOT NULL AND id IN (
      SELECT id FROM expenses WHERE created_at < now() - interval '1 day')
  ) THEN
    RAISE EXCEPTION 'the migration wrote keys onto existing rows';
  END IF;
  RAISE NOTICE 'ok  existing rows keep null keys and stay valid';

  -- Keep the error variable referenced so the block compiles under -Werror-ish
  -- settings; it documents that every case above checks its own failure.
  v_err := 'done';
END $$;

\echo 'idempotency.sql: all cases passed'
