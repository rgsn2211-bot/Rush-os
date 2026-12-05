-- B5-2b — owner capital: contributions and withdrawals as a type, not a word.
--
-- WHAT IS WRONG TODAY
--
-- The owner has put 517.060 BHD into this shop. The books know it only as three
-- manual cash movements whose `reason` column happens to read the free-text
-- string 'Owner injection'. A 20.000 BHD draw was taken out through the worker
-- cash-out screen, where it reads 'took cash sent boss benefit (Jassim)' and is
-- indistinguishable, to the database, from paying a plumber.
--
-- Three things follow from that, and all three matter:
--
-- 1. Nothing can total it. Asking "how much of my own money is in this shop"
--    means matching a string. The dropdown in the form offers 'Owner injection',
--    but the API accepts any non-empty text, so 'owner injection', 'my money'
--    and a typo are all equally valid and none of them add up.
--
-- 2. The P&L flag is a free checkbox on the same form. A contribution saved with
--    `affects_pl = true` becomes revenue; a withdrawal becomes an expense. Both
--    are category errors — capital is not trading — and the form permits both.
--    The fault this whole remediation exists for was a wrong default on a
--    dropdown, so a checkbox that can turn the owner's own money into profit is
--    not a theoretical risk.
--
-- 3. It is the figure that explains the business. The accounts show a 749.464 BHD
--    loss over five months and −288.836 BHD of money on hand. Neither number
--    says where the shop's money came from. Net capital introduced is the line
--    that joins them: the shop has consumed the owner's 497.060 BHD and is 288
--    further down. Without it the owner can read both figures and still not see
--    that trading is being funded out of their pocket.
--
-- WHAT THIS MIGRATION DOES NOT DO
--
-- It classifies nothing. The three injection movements and the 20.000 draw stay
-- exactly as they are. Reclassifying them is a historical correction (Part A,
-- phase 5), it needs the owner's approval, and a migration that string-matched
-- 'Owner injection' would be doing by guess what requirement 4 says must be
-- done by decision. The owner classifies each movement themselves, one click at
-- a time, through `classify_cash_movement_as_capital` below — and can undo it,
-- because that function never moves money.
--
-- Same discipline as B5-1's opening balances, which also seed nothing.

CREATE TABLE owner_capital_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Money the owner put in, or money the owner took out. Nothing else: this is
  -- not a chart of accounts, and a third kind would be a loan, which is a
  -- liability and belongs with payables.
  kind text NOT NULL CHECK (kind IN ('contribution', 'withdrawal')),
  account text NOT NULL CHECK (account IN ('register', 'bank')),
  -- Always positive. The direction is carried by `kind`, so a negative
  -- contribution cannot exist to mean a withdrawal — one fact, one column.
  amount_fils bigint NOT NULL CHECK (amount_fils > 0),
  -- The day the money actually moved.
  occurred_on date NOT NULL,
  note text,
  -- TRUE when this entry classified a cash movement that was already recorded,
  -- rather than posting one of its own.
  --
  -- It decides what removing the entry means. An entry that posted its own
  -- movement takes that movement with it: the money moved only because this
  -- record said so. An entry that adopted an existing movement must leave it
  -- behind, because the money genuinely moved and only the label was wrong.
  -- Removing a label must never destroy a recorded movement — that is precisely
  -- how the 20.000 BHD withdrawal lost its ledger entry (B2-3).
  adopted_movement boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES auth.users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX owner_capital_entries_occurred_on_idx
  ON owner_capital_entries (occurred_on);

CREATE TRIGGER owner_capital_entries_updated_at
  BEFORE UPDATE ON owner_capital_entries
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE owner_capital_entries ENABLE ROW LEVEL SECURITY;

-- Owner only. A worker must never see financial data (CLAUDE.md), and the
-- POS manager's remit stops short of Money.
CREATE POLICY owner_capital_entries_owner_all ON owner_capital_entries
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

COMMENT ON TABLE owner_capital_entries IS
  'Money the owner put into or took out of the shop. Each entry owns exactly '
  'one tagged owner_capital cash movement, which it either posted itself or '
  'adopted from an existing unclassified movement.';

-- ---------------------------------------------------------------------------
-- Capital can never reach the P&L
-- ---------------------------------------------------------------------------
-- Putting money in is not a sale and taking it out is not a cost. Both
-- functions below write `affects_pl = false`, so no path here can set it — but
-- stating it as a constraint means it stays true for paths written later, and
-- it is checked by the database rather than remembered by a developer.
--
-- Written NULL-safe deliberately. `affects_pl` is NOT NULL today, so
-- `affects_pl = false` would be adequate; if a later migration ever relaxes
-- that, `= false` on a NULL yields NULL, and Postgres accepts a row whose CHECK
-- is NULL. That exact trap let an untyped platform charge through the fee_kind
-- constraint in B4-2, and three-valued logic has now cost this remediation
-- three separate bugs. `IS NOT TRUE` cannot return NULL, so it cannot repeat.
ALTER TABLE cash_movements
  ADD CONSTRAINT cash_movements_capital_not_pl CHECK (
    source_type IS DISTINCT FROM 'owner_capital' OR affects_pl IS NOT TRUE
  );

-- ---------------------------------------------------------------------------
-- Record owner capital (B0: entry + movement together)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_owner_capital(
  p_kind        text,
  p_account     text,
  p_amount_fils bigint,
  p_occurred_on date,
  p_note        text,
  p_actor       uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_kind NOT IN ('contribution', 'withdrawal') THEN
    RAISE EXCEPTION 'Unknown capital kind %', p_kind;
  END IF;
  IF p_account NOT IN ('register', 'bank') THEN
    RAISE EXCEPTION 'Unknown account %', p_account;
  END IF;
  IF p_amount_fils IS NULL OR p_amount_fils <= 0 THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;

  INSERT INTO owner_capital_entries
    (kind, account, amount_fils, occurred_on, note, adopted_movement, created_by)
  VALUES
    (p_kind, p_account, p_amount_fils, p_occurred_on, p_note, false, p_actor)
  RETURNING id INTO v_id;

  INSERT INTO cash_movements (
    direction, reason, amount_fils, method, occurred_on,
    affects_pl, account, source_type, source_id, note, created_by
  ) VALUES (
    CASE WHEN p_kind = 'contribution' THEN 'in' ELSE 'out' END,
    CASE WHEN p_kind = 'contribution'
      THEN 'Owner money in' ELSE 'Owner money out' END,
    p_amount_fils,
    CASE WHEN p_account = 'register' THEN 'Cash' ELSE 'Bank transfer' END,
    p_occurred_on,
    -- Never trading. See the constraint above.
    false,
    p_account, 'owner_capital', v_id, p_note, p_actor
  );

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_owner_capital(
  text, text, bigint, date, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_owner_capital(
  text, text, bigint, date, text, uuid) TO authenticated;

COMMENT ON FUNCTION public.record_owner_capital IS
  'Record money the owner put in or took out, with its ledger movement, in one '
  'transaction. Runs as the caller, so RLS applies.';

-- ---------------------------------------------------------------------------
-- Classify a movement that is already recorded
-- ---------------------------------------------------------------------------
-- The shop's existing owner money is already in the ledger as untyped manual
-- movements. This adopts one: it creates the entry and re-tags the movement.
--
-- IT DOES NOT POST A MOVEMENT AND DOES NOT DELETE ONE. The money moved on the
-- day it moved, for the amount it moved, and it is already in every balance and
-- every historical figure. Deleting and re-posting would mint a new row with a
-- new id and a new creation date to say something the ledger already says
-- correctly; posting a second one would double the money. Only the label is
-- missing, so only the label is written.
--
-- There is no `kind` parameter. An `in` movement can only be a contribution and
-- an `out` movement can only be a withdrawal, so the kind is read off the
-- movement and the caller cannot contradict it. Amount, account and date come
-- from the movement too: the entry is incapable of disagreeing with the money
-- it describes.
--
-- Only an unclassified movement can be adopted. A movement already carrying a
-- `source_type` belongs to an expense, a purchase payment, a settlement or a
-- transfer, and stealing it would leave that record claiming a movement that no
-- longer points at it.

CREATE OR REPLACE FUNCTION public.classify_cash_movement_as_capital(
  p_movement_id uuid,
  p_note        text,
  p_actor       uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_mv  cash_movements;
  v_id  uuid;
BEGIN
  SELECT * INTO v_mv FROM cash_movements WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cash movement not found';
  END IF;

  -- IS DISTINCT FROM, not <>: a NULL source_type is the case this is looking
  -- for, and `v_mv.source_type <> ''` on a NULL is NULL, which an IF treats as
  -- false. That misreading is why 106 comparisons were rewritten in an earlier
  -- phase.
  IF v_mv.source_type IS NOT NULL THEN
    RAISE EXCEPTION
      'This movement was posted by a % and cannot be reclassified',
      replace(v_mv.source_type, '_', ' ');
  END IF;

  IF v_mv.affects_pl THEN
    -- Recorded as trading. Capital is not trading, and silently clearing the
    -- flag would move a figure the owner has already seen in a profit report.
    RAISE EXCEPTION
      'This movement is marked as affecting profit and loss. Owner money is '
      'neither income nor a cost, so clear that flag before classifying it';
  END IF;

  INSERT INTO owner_capital_entries
    (kind, account, amount_fils, occurred_on, note, adopted_movement, created_by)
  VALUES (
    CASE WHEN v_mv.direction = 'in' THEN 'contribution' ELSE 'withdrawal' END,
    v_mv.account, v_mv.amount_fils, v_mv.occurred_on,
    p_note, true, p_actor
  )
  RETURNING id INTO v_id;

  UPDATE cash_movements
     SET source_type = 'owner_capital',
         source_id   = v_id
   WHERE id = p_movement_id;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.classify_cash_movement_as_capital(
  uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.classify_cash_movement_as_capital(
  uuid, text, uuid) TO authenticated;

COMMENT ON FUNCTION public.classify_cash_movement_as_capital IS
  'Label an already-recorded unclassified cash movement as owner capital. '
  'Creates the entry and re-tags the movement; moves no money.';

-- ---------------------------------------------------------------------------
-- Remove a capital entry
-- ---------------------------------------------------------------------------
-- What this reverses depends on what the entry did, which is the whole purpose
-- of `adopted_movement`:
--
--   posted its own movement -> delete the movement with the entry
--   adopted an existing one -> un-tag it and leave it in the ledger
--
-- The second case is a correction of a label, so the money survives it. Getting
-- this wrong in either direction is a real loss: deleting an adopted movement
-- destroys a genuine recorded payment, and keeping a self-posted one leaves
-- money in the account with nothing to explain it.

CREATE OR REPLACE FUNCTION public.delete_owner_capital(
  p_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_adopted boolean;
BEGIN
  SELECT adopted_movement INTO v_adopted
    FROM owner_capital_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Capital entry not found';
  END IF;

  IF v_adopted THEN
    UPDATE cash_movements
       SET source_type = NULL, source_id = NULL
     WHERE source_type = 'owner_capital' AND source_id = p_id;
  ELSE
    DELETE FROM cash_movements
     WHERE source_type = 'owner_capital' AND source_id = p_id;
  END IF;

  DELETE FROM owner_capital_entries WHERE id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_owner_capital(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_owner_capital(uuid) TO authenticated;
