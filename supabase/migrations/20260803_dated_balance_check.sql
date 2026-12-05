-- ============================================================================
-- Rush OS — a balance check is measured against the date it was taken
-- ============================================================================
--
-- Two bugs in the same small operation.
--
-- 1. WRONG EXPECTATION. The expected figure came from the account's ALL-TIME
--    balance, whatever date the owner said the count was taken on. Counting the
--    register as it stood last Tuesday and entering it today therefore compared
--    Tuesday's cash against today's books, so every movement in between showed
--    up as a discrepancy — and then got posted as one. Both balance checks in
--    the live data are dated the day they were entered, so this has not bitten
--    yet; it would the first time the owner reconciled a past date.
--
-- 2. NOT ATOMIC. The adjustment row and its cash movement were two writes. A
--    failure between them leaves either a recorded check that moved no money,
--    or (on delete) a reversed movement with the check still claiming it.
--
-- The expected figure is computed HERE rather than passed in, so it is read in
-- the same transaction that writes it: a movement posted between the app's read
-- and the insert can no longer make the stored expectation wrong. It is a sum of
-- the ledger, not a business rule, so it belongs in SQL — unlike settlement
-- commission, which stays in the service.

CREATE OR REPLACE FUNCTION public.record_balance_check(
  p_account     text,
  p_occurred_on date,
  p_actual_fils bigint,
  p_affects_pl  boolean,
  p_note        text,
  p_actor       uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_expected bigint;
  v_diff     bigint;
  v_id       uuid;
BEGIN
  IF p_account NOT IN ('register', 'bank') THEN
    RAISE EXCEPTION 'Unknown account %', p_account;
  END IF;
  IF p_actual_fils IS NULL OR p_actual_fils < 0 THEN
    RAISE EXCEPTION 'A counted balance cannot be negative';
  END IF;

  -- What the books said that account held at the END of that day. Inclusive, so
  -- a check dated today counts today's movements.
  SELECT coalesce(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_expected
    FROM cash_movements
   WHERE account = p_account AND occurred_on <= p_occurred_on;

  v_diff := p_actual_fils - v_expected;

  INSERT INTO balance_adjustments
    (account, expected_fils, actual_fils, diff_fils, note, occurred_on,
     created_by)
  VALUES (p_account, v_expected, p_actual_fils, v_diff, p_note, p_occurred_on,
          p_actor)
  RETURNING id INTO v_id;

  -- Only a real difference posts anything. A check that agrees with the books
  -- is still worth recording — it is the evidence the account was reconciled.
  IF v_diff <> 0 THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, note, created_by
    ) VALUES (
      CASE WHEN v_diff > 0 THEN 'in' ELSE 'out' END,
      'Balance adjustment — ' ||
        CASE WHEN p_account = 'register' THEN 'Register' ELSE 'Bank' END,
      abs(v_diff),
      CASE WHEN p_account = 'register' THEN 'Cash' ELSE 'Bank transfer' END,
      p_occurred_on, p_affects_pl, p_account, 'balance_adjustment', v_id,
      p_note, p_actor
    );
  END IF;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION public.record_balance_check IS
  'Record a counted balance for one account and post the difference, in one '
  'transaction. The expectation is the account''s ledger balance as of '
  'occurred_on, not today''s. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.record_balance_check(
  text, date, bigint, boolean, text, uuid
) TO authenticated;

-- ----------------------------------------------------------------------------
-- Deleting a check reverses it, together
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_balance_check(
  p_id uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_found uuid;
BEGIN
  SELECT id INTO v_found FROM balance_adjustments WHERE id = p_id FOR UPDATE;
  IF v_found IS NULL THEN
    RAISE EXCEPTION 'Adjustment not found';
  END IF;

  DELETE FROM cash_movements
   WHERE source_type = 'balance_adjustment' AND source_id = p_id;
  DELETE FROM balance_adjustments WHERE id = p_id;

  RETURN p_id;
END;
$$;

COMMENT ON FUNCTION public.delete_balance_check IS
  'Delete a balance check and reverse its posted movement in one transaction.';

-- The column's own comment said "what the app computed at confirm time", which
-- is exactly what it must no longer be.
COMMENT ON COLUMN balance_adjustments.expected_fils IS
  'The account''s ledger balance as of occurred_on, computed inside '
  'record_balance_check — not a figure passed in by the application.';

GRANT EXECUTE ON FUNCTION public.delete_balance_check(uuid) TO authenticated;
