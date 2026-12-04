-- ============================================================================
-- Rush OS — a register-to-bank deposit is one transaction, not two inserts
-- ============================================================================
--
-- A deposit moves money out of the register and into the bank. Those were two
-- separate PostgREST inserts, so a failure or a crash between them left the
-- money out of the till and never in the bank: destroyed, from the reports'
-- point of view, with both accounts permanently disagreeing.
--
-- Phase 2 could only mitigate that. It gave both legs one shared transfer id so
-- a stray leg was findable, and deleted the first leg if the second failed. That
-- compensating delete is not a transaction: it does nothing if the process dies
-- between the two statements, and it can itself fail.
--
-- An isolated Postgres cluster now exists (scripts/dev-db.sh), so the real fix
-- is testable: a plpgsql function body is one transaction, so both legs commit
-- or neither does. This is row "Register->bank transfer" of the B0 table.

-- ----------------------------------------------------------------------------
-- The function
-- ----------------------------------------------------------------------------
-- SECURITY INVOKER (the default): it runs as the caller, so the owner-only RLS
-- policy on cash_movements still decides who may post a transfer. A
-- SECURITY DEFINER function here would quietly let a worker move money.
--
-- Deliberately does NOT refuse a transfer that overdraws the register. The owner
-- is warned in the form, with current and projected balances, and may continue:
-- a till can genuinely be counted short, and a database that refuses the entry
-- just means the books stop matching the cash. Blocking is the UI's choice to
-- offer, not the ledger's to impose.
CREATE OR REPLACE FUNCTION public.transfer_register_to_bank(
  p_amount_fils bigint,
  p_occurred_on date,
  p_note        text,
  p_actor       uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_transfer_id uuid := gen_random_uuid();
BEGIN
  IF p_amount_fils IS NULL OR p_amount_fils <= 0 THEN
    RAISE EXCEPTION 'A transfer must be more than zero';
  END IF;

  -- Both legs carry the same source_type/source_id, which is what lets the Cash
  -- Log refuse to delete one on its own and lets the pair be reversed together.
  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl,
     account, source_type, source_id, note, created_by)
  VALUES
    ('out', 'Deposit to bank', p_amount_fils, 'Cash', p_occurred_on, false,
     'register', 'cash_transfer', v_transfer_id, p_note, p_actor),
    ('in', 'Deposit from register', p_amount_fils, 'Bank transfer',
     p_occurred_on, false, 'bank', 'cash_transfer', v_transfer_id, p_note,
     p_actor);

  -- One statement would already be atomic, but the pair is asserted explicitly:
  -- a future edit that splits them back apart, or an RLS policy that silently
  -- filters one row, fails here instead of in the owner's balances.
  IF (SELECT count(*) FROM cash_movements
       WHERE source_type = 'cash_transfer' AND source_id = v_transfer_id) <> 2
  THEN
    RAISE EXCEPTION 'A transfer must post exactly two legs';
  END IF;

  RETURN v_transfer_id;
END;
$$;

COMMENT ON FUNCTION public.transfer_register_to_bank IS
  'Post both legs of a register-to-bank deposit in one transaction. Returns the '
  'shared transfer id. Runs as the caller, so RLS applies. Does not refuse an '
  'overdraw: the form warns and the owner decides.';

GRANT EXECUTE ON FUNCTION public.transfer_register_to_bank(
  bigint, date, text, uuid
) TO authenticated;
