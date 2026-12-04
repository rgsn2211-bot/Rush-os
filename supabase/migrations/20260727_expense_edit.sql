-- ============================================================================
-- Rush OS — editable expenses, atomically, with an audit record
-- ============================================================================
--
-- Until now an expense could only be deleted and re-created. Correcting a wrong
-- payment method therefore destroyed the record's identity and its history, and
-- 0 of the 40 expenses ever recorded had been modified. The 2026-09-26
-- electricity bill that was saved as "Cash" and came out of the till could not
-- be put right at all.
--
-- Editing an expense touches four things: the expense row, its lines, the cash
-- movement it posted, and (when the method changes) which account that movement
-- debits. Those must not half-apply — a failure between them would leave an
-- expense claiming money moved from an account that was never debited, which is
-- exactly the state `update_purchase` can leave a purchase in today. A plpgsql
-- function body is one transaction, so all four happen or none do.

-- ----------------------------------------------------------------------------
-- 1. Audit record
-- ----------------------------------------------------------------------------
-- The cash movement is REPLACED rather than reversed-and-reposted. A reversing
-- pair would keep the history inside the Cash Log, but it puts three rows in the
-- ledger for every correction, and a single cafe owner reads that log daily. The
-- history lives here instead, where it does not compete with the ledger: full
-- before/after snapshots, so any edit can be reconstructed or undone by hand.
CREATE TABLE IF NOT EXISTS expense_edits (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id  uuid NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  edited_by   uuid REFERENCES auth.users(id),
  edited_at   timestamptz NOT NULL DEFAULT now(),
  -- The whole expense, its lines and its movement as they stood before/after.
  before_json jsonb NOT NULL,
  after_json  jsonb NOT NULL,
  note        text
);

CREATE INDEX IF NOT EXISTS expense_edits_expense_idx
  ON expense_edits (expense_id, edited_at DESC);

ALTER TABLE expense_edits ENABLE ROW LEVEL SECURITY;

-- Financial history is owner-only. Workers and the POS manager must never read
-- it (POS manager has no Money access at all).
DROP POLICY IF EXISTS expense_edits_owner_all ON expense_edits;
CREATE POLICY expense_edits_owner_all ON expense_edits
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'owner'
    )
  );

-- ----------------------------------------------------------------------------
-- 2. The database-level "Cash" default comes off
-- ----------------------------------------------------------------------------
-- The expense form's "Cash" default is what mis-routed the September bill. The
-- same trap sits one layer down: expenses.method defaults to 'Cash' in the
-- schema, so any future insert that forgets the column repeats the mistake
-- silently. Every caller supplies it, so dropping the default breaks nothing and
-- turns a silent wrong answer into a loud one.
ALTER TABLE expenses ALTER COLUMN method DROP DEFAULT;

-- ----------------------------------------------------------------------------
-- 3. The edit itself, all or nothing
-- ----------------------------------------------------------------------------
-- SECURITY INVOKER (the default): the function runs as the caller, so the RLS
-- policies above and on expenses / expense_lines / cash_movements still decide
-- what is allowed. A worker calling this gets nothing.
CREATE OR REPLACE FUNCTION public.update_expense_with_movement(
  p_expense_id      uuid,
  p_spent_on        date,
  p_method          text,
  p_account         text,
  p_note            text,
  p_total_fils      bigint,
  -- [{"category": "...", "amount_fils": 1000, "description": "..."}]
  p_lines           jsonb,
  p_movement_reason text,
  p_actor           uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_before jsonb;
  v_after  jsonb;
BEGIN
  IF p_account NOT IN ('register', 'bank') THEN
    RAISE EXCEPTION 'Unknown account %', p_account;
  END IF;
  IF p_total_fils < 0 THEN
    RAISE EXCEPTION 'An expense total cannot be negative';
  END IF;
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'An expense needs at least one line';
  END IF;

  -- Snapshot first: FOR UPDATE both locks the row and proves it is visible under
  -- RLS. No row means either it does not exist or the caller may not see it;
  -- either way the answer is the same.
  SELECT jsonb_build_object(
           'expense', to_jsonb(e),
           'lines', COALESCE(
             (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id)
                FROM expense_lines l WHERE l.expense_id = e.id), '[]'::jsonb),
           'movements', COALESCE(
             (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id)
                FROM cash_movements m
               WHERE m.source_type = 'expense' AND m.source_id = e.id),
             '[]'::jsonb)
         )
    INTO v_before
    FROM expenses e
   WHERE e.id = p_expense_id
     FOR UPDATE OF e;

  IF v_before IS NULL THEN
    RAISE EXCEPTION 'Expense % not found', p_expense_id;
  END IF;

  UPDATE expenses
     SET spent_on   = p_spent_on,
         method     = p_method,
         account    = p_account,
         note       = p_note,
         total_fils = p_total_fils,
         updated_at = now()
   WHERE id = p_expense_id;

  -- Lines are replaced wholesale: the owner edits the whole receipt, and
  -- matching old lines to new ones would be guesswork.
  DELETE FROM expense_lines WHERE expense_id = p_expense_id;
  INSERT INTO expense_lines (expense_id, category, amount_fils, description)
  SELECT p_expense_id,
         l->>'category',
         (l->>'amount_fils')::bigint,
         NULLIF(l->>'description', '')
    FROM jsonb_array_elements(p_lines) AS l;

  -- The movement is rebuilt from the corrected expense, so a changed method
  -- moves the money to the right account without anyone re-entering it. This is
  -- the only sanctioned way to remove an expense's movement: the Cash Log itself
  -- refuses, precisely so corrections come through here.
  DELETE FROM cash_movements
   WHERE source_type = 'expense' AND source_id = p_expense_id;

  IF p_total_fils > 0 THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, created_by
    ) VALUES (
      'out', p_movement_reason, p_total_fils, p_method, p_spent_on,
      true, p_account, 'expense', p_expense_id, p_actor
    );
  END IF;

  SELECT jsonb_build_object(
           'expense', to_jsonb(e),
           'lines', COALESCE(
             (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id)
                FROM expense_lines l WHERE l.expense_id = e.id), '[]'::jsonb),
           'movements', COALESCE(
             (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id)
                FROM cash_movements m
               WHERE m.source_type = 'expense' AND m.source_id = e.id),
             '[]'::jsonb)
         )
    INTO v_after
    FROM expenses e
   WHERE e.id = p_expense_id;

  INSERT INTO expense_edits (expense_id, edited_by, before_json, after_json)
  VALUES (p_expense_id, p_actor, v_before, v_after);

  RETURN p_expense_id;
END;
$$;

COMMENT ON FUNCTION public.update_expense_with_movement IS
  'Edit an expense and rebuild its cash movement in one transaction. Runs as the '
  'caller, so RLS applies. Writes an expense_edits audit row with before/after '
  'snapshots of the expense, its lines and its movements.';

GRANT EXECUTE ON FUNCTION public.update_expense_with_movement(
  uuid, date, text, text, text, bigint, jsonb, text, uuid
) TO authenticated;
