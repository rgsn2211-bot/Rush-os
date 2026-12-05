-- B5-1 — a dated opening balance per account.
--
-- A general accounting feature, built because a ledger that starts at zero can
-- only describe money it has watched move: onboarding an account that already
-- held something, recording the float the register started with, opening a new
-- set of books.
--
-- EXPLICITLY NOT FOR THE CURRENT DISCREPANCY. The audit established that the
-- register reconciles to the fil from its recorded movements alone
-- (558,200 + 517,060 − 99,500 − 526,165 − 491,024 = −41,429), and the roadmap
-- is unambiguous that no opening balance or plug figure is to be invented to
-- make the numbers agree. This migration seeds nothing. Both accounts begin with
-- no opening balance, exactly as they are today, and the owner enters one only
-- where a real starting amount existed.
--
-- WHY IT POSTS A CASH MOVEMENT
--
-- Every account balance in this codebase is derived from `cash_movements`:
-- `getCashPosition`, `getRegisterBalance`, `getBankBalance`, `getBalanceAsOf`,
-- the drawer reconciliation and the closing's expected cash all sum that one
-- table. An opening balance held only in a table of its own would have to be
-- added to each of them by hand, and the first reader that forgot it would
-- report a different balance for the same account than its neighbour — the
-- exact class of divergence under remediation.
--
-- So the declaration lives in `account_opening_balances`, with who made it and
-- why, and posts one tagged `opening_balance` movement. Every existing balance
-- path then picks it up with no change at all. This is the shape
-- `balance_adjustments` already uses, and the roadmap asks for that pattern to
-- be reused.
--
-- The movement carries `affects_pl = false`. An opening balance is a position,
-- not trading: counting it as income would turn the act of writing down what
-- was already in the till into a month's profit.
--
-- ONE PER ACCOUNT, NOT ONE PER PERIOD
--
-- A deviation from the roadmap, which spoke of a dated opening balance "for
-- starting a new financial year". In a continuous ledger a second opening
-- balance double-counts: the new year's opening figure IS the old year's
-- closing figure, already present as the movements that produced it. Adding it
-- again would overstate the account by a whole year's trading.
--
-- `UNIQUE (account)` makes that impossible rather than merely discouraged. What
-- a year boundary actually needs is a period close and lock, which is B5-2's
-- job and the right tool for it. The date is still essential and kept:
-- `getBalanceAsOf` on a date before the float existed must not include it.

CREATE TABLE account_opening_balances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account text NOT NULL CHECK (account IN ('register', 'bank')),
  -- The date the account held this amount. The ledger's starting point, so
  -- movements before it are earlier than the books exist for.
  effective_on date NOT NULL,
  -- Signed: a bank account can open overdrawn. The register cannot in practice,
  -- but refusing it here would be a rule about reality, not about accounting.
  amount_fils bigint NOT NULL,
  note text,
  created_by uuid REFERENCES auth.users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- One starting point per account. See the note above.
  UNIQUE (account)
);

CREATE TRIGGER account_opening_balances_updated_at
  BEFORE UPDATE ON account_opening_balances
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE account_opening_balances ENABLE ROW LEVEL SECURITY;

CREATE POLICY account_opening_balances_owner_all ON account_opening_balances
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

COMMENT ON TABLE account_opening_balances IS
  'What an account held before the ledger began. One per account. Posts a '
  'tagged opening_balance cash movement so every balance path includes it.';

-- ---------------------------------------------------------------------------
-- Record or replace an opening balance (B0: declaration + movement together)
-- ---------------------------------------------------------------------------
-- Replacing is an UPDATE of the declaration and a rewrite of its movement, not
-- a reversal pair. A reversal dated today would leave every historical balance
-- between the two dates wrong, and three ledger rows to say "the till started
-- with 50" is unreadable — the same reasoning as the expense edit in B2-1.
-- The declaration's own `updated_at` and the audit note carry the change.

CREATE OR REPLACE FUNCTION public.record_opening_balance(
  p_account      text,
  p_effective_on date,
  p_amount_fils  bigint,
  p_note         text,
  p_actor        uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_account NOT IN ('register', 'bank') THEN
    RAISE EXCEPTION 'Unknown account %', p_account;
  END IF;

  INSERT INTO account_opening_balances
    (account, effective_on, amount_fils, note, created_by)
  VALUES (p_account, p_effective_on, p_amount_fils, p_note, p_actor)
  ON CONFLICT (account) DO UPDATE
    SET effective_on = EXCLUDED.effective_on,
        amount_fils  = EXCLUDED.amount_fils,
        note         = EXCLUDED.note
  RETURNING id INTO v_id;

  -- The movement is rewritten rather than adjusted, so the ledger never holds
  -- two opening balances for one account.
  DELETE FROM cash_movements
  WHERE source_type = 'opening_balance' AND source_id = v_id;

  IF p_amount_fils <> 0 THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, note, created_by
    ) VALUES (
      CASE WHEN p_amount_fils > 0 THEN 'in' ELSE 'out' END,
      'Opening balance — ' ||
        CASE WHEN p_account = 'register' THEN 'Register' ELSE 'Bank' END,
      abs(p_amount_fils),
      CASE WHEN p_account = 'register' THEN 'Cash' ELSE 'Bank transfer' END,
      p_effective_on,
      -- Never trading. See the note above.
      false,
      p_account, 'opening_balance', v_id, p_note, p_actor
    );
  END IF;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_opening_balance(
  text, date, bigint, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_opening_balance(
  text, date, bigint, text, uuid) TO authenticated;

COMMENT ON FUNCTION public.record_opening_balance IS
  'Set or replace one account''s opening balance and its ledger movement in one '
  'transaction. Runs as the caller, so RLS applies.';

-- ---------------------------------------------------------------------------
-- Remove an opening balance, reversing its movement
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.delete_opening_balance(
  p_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  PERFORM 1 FROM account_opening_balances WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Opening balance not found';
  END IF;

  DELETE FROM cash_movements
  WHERE source_type = 'opening_balance' AND source_id = p_id;

  DELETE FROM account_opening_balances WHERE id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_opening_balance(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_opening_balance(uuid) TO authenticated;
