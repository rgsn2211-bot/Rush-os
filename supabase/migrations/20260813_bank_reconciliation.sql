-- B5-2c — bank reconciliation: explain the gap instead of writing it off.
--
-- WHAT IS WRONG TODAY
--
-- "Adjust Balances" (B2-6) asks the owner what the account really holds, logs
-- the difference and posts it. That is a balance CHECK, and it is useful. It is
-- not a reconciliation, because it has no way to say *which* transactions the
-- difference is made of — so the difference becomes one lump with a note.
--
-- Both bank checks in five months did exactly that:
--
--   2026-08-06  expected 282,684  counted 280,356  diff  −2,328
--               note: "end of july check"
--   2026-09-17  expected 591,771  counted 420,000  diff −171,771
--               note: "170 bhd old brazil beans bill"
--
-- Those two movements are the WHOLE of the "other P&L" line on the Profit
-- report: −174,099 fils, verified against the live ledger — no other
-- profit-affecting movement outside expenses exists. So 174.099 BHD of this
-- shop's recorded loss is, in substance, "we do not know".
--
-- Look closely at the second one. The owner named a 170 BHD bill; the gap was
-- 171.771. Even their own explanation leaves 1,771 fils unaccounted for, and it
-- went into the loss unnoticed because there was nothing to subtract it from.
-- And the 170 BHD itself was presumably a real supplier bill: as a write-off it
-- is in "other" in September, when as an expense it would have been in the
-- right category in the month it belonged to.
--
-- WHAT A RECONCILIATION ADDS
--
-- One fact per movement: did the bank show it, or not. With that, the gap
-- decomposes and each part has a different answer:
--
--   in the books, not yet on the statement -> an outstanding item. Fine. Wait.
--   on the statement, not in the books     -> a missing transaction. Record it.
--   neither                                -> genuinely unexplained.
--
-- `cleared_on` carries that fact, so:
--
--   book balance    = every movement up to the date      (what the books say)
--   cleared balance = movements the bank has shown       (what the bank says)
--   statement − cleared = what nothing in the books explains
--
-- A clean reconciliation is one where that last figure is zero.
--
-- THIS POSTS NOTHING. Deliberately. The existing balance-adjustment path is
-- still there for a residue the owner decides to absorb, and it already asks
-- for the date and whether it hits the P&L. A reconciliation that posted the
-- residue itself would be the feature it replaces, wearing a better name.

-- ---------------------------------------------------------------------------
-- Did the bank show this movement?
-- ---------------------------------------------------------------------------
-- NULL means "not yet", which is the honest default for every movement already
-- recorded: nobody has checked any of them against a statement. It must not
-- default to a date, or the first reconciliation would start by claiming the
-- bank had confirmed five months of entries.
ALTER TABLE cash_movements ADD COLUMN cleared_on date;

CREATE INDEX cash_movements_cleared_on_idx
  ON cash_movements (account, cleared_on);

COMMENT ON COLUMN cash_movements.cleared_on IS
  'The statement date on which the bank (or the till count) showed this '
  'movement. NULL means it has not been seen on a statement yet.';

-- ---------------------------------------------------------------------------
-- The sign-off
-- ---------------------------------------------------------------------------

CREATE TABLE bank_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account text NOT NULL CHECK (account IN ('register', 'bank')),
  -- The statement's closing date.
  as_of date NOT NULL,
  -- What the statement says, signed: an account can be overdrawn.
  statement_balance_fils bigint NOT NULL,
  -- What was true when this was signed off.
  --
  -- Stored, although both are derivable, BECAUSE they are derivable: a
  -- reconciliation is a statement about a moment, and recomputing it later can
  -- give a different answer — a movement dated before `as_of` and entered
  -- afterwards changes the book balance behind a completed reconciliation.
  -- That divergence is worth knowing about, so both figures are kept and the
  -- application compares them on read. Elsewhere in this codebase a derived
  -- total is never stored, for the opposite reason: it would be free to drift
  -- silently. Here the drift is the finding.
  book_balance_fils bigint NOT NULL,
  cleared_balance_fils bigint NOT NULL,
  -- statement − cleared. Zero is a clean reconciliation.
  unexplained_fils bigint NOT NULL,
  note text,
  created_by uuid REFERENCES auth.users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- One statement date per account. Re-doing it replaces it rather than
  -- stacking a second opinion about the same closing balance.
  UNIQUE (account, as_of)
);

CREATE TRIGGER bank_reconciliations_updated_at
  BEFORE UPDATE ON bank_reconciliations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE bank_reconciliations ENABLE ROW LEVEL SECURITY;

CREATE POLICY bank_reconciliations_owner_all ON bank_reconciliations
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

COMMENT ON TABLE bank_reconciliations IS
  'One account reconciled to one statement date: what the statement said, what '
  'the books said, and what neither explained.';

-- ---------------------------------------------------------------------------
-- Complete a reconciliation (B0: the marks and the sign-off together)
-- ---------------------------------------------------------------------------
-- Clearing the movements and recording the figures are one operation. Split,
-- a failure between them leaves a sign-off whose cleared balance the movements
-- do not support, or marks with nothing recording why they were made — and the
-- next reconciliation would be measured against a half-finished one.

CREATE OR REPLACE FUNCTION public.complete_bank_reconciliation(
  p_account                text,
  p_as_of                  date,
  p_statement_balance_fils bigint,
  p_clear_movement_ids     uuid[],
  p_note                   text,
  p_actor                  uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_id      uuid;
  v_book    bigint;
  v_cleared bigint;
  v_bad     integer;
BEGIN
  IF p_account NOT IN ('register', 'bank') THEN
    RAISE EXCEPTION 'Unknown account %', p_account;
  END IF;
  IF p_statement_balance_fils IS NULL THEN
    RAISE EXCEPTION 'A statement balance is required, even when it is zero';
  END IF;

  -- Every id must name a movement in THIS account dated on or before the
  -- statement date. Marking a movement from the other account, or one the
  -- statement cannot possibly have shown yet, would put the cleared balance
  -- beyond anything the bank said.
  --
  -- Counted rather than filtered out: silently ignoring an id would leave the
  -- owner believing a line was ticked off when it was not, which is the class
  -- of quiet disagreement this remediation keeps finding.
  SELECT count(*) INTO v_bad
  FROM unnest(COALESCE(p_clear_movement_ids, '{}'::uuid[])) AS t (id)
  WHERE NOT EXISTS (
    SELECT 1 FROM cash_movements m
     WHERE m.id = t.id
       AND m.account = p_account
       AND m.occurred_on <= p_as_of
  );
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      '% of the movements to clear are not in this account on or before %',
      v_bad, p_as_of;
  END IF;

  UPDATE cash_movements
     SET cleared_on = p_as_of
   WHERE id = ANY (COALESCE(p_clear_movement_ids, '{}'::uuid[]));

  -- What the books say, and what the bank has confirmed, both as at the
  -- statement date and both measured the way every other balance in this
  -- codebase is measured.
  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_book
  FROM cash_movements
  WHERE account = p_account AND occurred_on <= p_as_of;

  SELECT COALESCE(sum(CASE WHEN direction = 'in' THEN amount_fils
                           ELSE -amount_fils END), 0)
    INTO v_cleared
  FROM cash_movements
  WHERE account = p_account AND cleared_on IS NOT NULL
    AND cleared_on <= p_as_of;

  INSERT INTO bank_reconciliations (
    account, as_of, statement_balance_fils, book_balance_fils,
    cleared_balance_fils, unexplained_fils, note, created_by
  ) VALUES (
    p_account, p_as_of, p_statement_balance_fils, v_book,
    v_cleared, p_statement_balance_fils - v_cleared, p_note, p_actor
  )
  ON CONFLICT (account, as_of) DO UPDATE
    SET statement_balance_fils = EXCLUDED.statement_balance_fils,
        book_balance_fils      = EXCLUDED.book_balance_fils,
        cleared_balance_fils   = EXCLUDED.cleared_balance_fils,
        unexplained_fils       = EXCLUDED.unexplained_fils,
        note                   = EXCLUDED.note
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.complete_bank_reconciliation(
  text, date, bigint, uuid[], text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.complete_bank_reconciliation(
  text, date, bigint, uuid[], text, uuid) TO authenticated;

COMMENT ON FUNCTION public.complete_bank_reconciliation IS
  'Mark the statement''s movements cleared and record the sign-off in one '
  'transaction. Posts no cash movement: a residue is explained, not absorbed.';

-- ---------------------------------------------------------------------------
-- Take a clearing mark back off
-- ---------------------------------------------------------------------------
-- The owner ticked the wrong line. This leaves any completed reconciliation
-- that counted it alone, and its stored cleared balance then disagrees with a
-- fresh one — which the application reports as drift rather than hiding.

CREATE OR REPLACE FUNCTION public.unclear_cash_movement(
  p_movement_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  PERFORM 1 FROM cash_movements WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cash movement not found';
  END IF;

  UPDATE cash_movements SET cleared_on = NULL WHERE id = p_movement_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.unclear_cash_movement(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.unclear_cash_movement(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- Remove a sign-off
-- ---------------------------------------------------------------------------
-- The clearing marks STAY. They are facts about what the bank showed, and they
-- are not owned by the sign-off that happened to record them — the same reason
-- removing an owner-capital label keeps its cash movement (B5-2b). Deleting a
-- reconciliation that silently un-cleared five months of movements would be
-- destroying the work rather than withdrawing the conclusion.

CREATE OR REPLACE FUNCTION public.delete_bank_reconciliation(
  p_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  PERFORM 1 FROM bank_reconciliations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reconciliation not found';
  END IF;

  DELETE FROM bank_reconciliations WHERE id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.delete_bank_reconciliation(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_bank_reconciliation(uuid) TO authenticated;
