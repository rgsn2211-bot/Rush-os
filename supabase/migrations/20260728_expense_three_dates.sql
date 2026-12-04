-- ============================================================================
-- Rush OS — an expense has three dates, not one
-- ============================================================================
--
-- `spent_on` was doing three jobs at once and getting two of them wrong.
--
-- The P&L keys on it, so it is really the RECOGNITION date — which period the
-- cost belongs to. But `markRecurringPaid` dates the cash movement "today"
-- while dating the expense to its period, so the two disagree by construction:
-- 865,000 fils of bank outflow on 2026-11-09 covers periods from 2026-08-16 to
-- 2026-11-01, and 830,000 fils on 2026-12-04 covers 2026-11-02 to 2026-12-02.
-- Nothing records when a bill FALLS DUE at all, so payables cannot be aged.
--
--   recognised_on  which P&L period the cost belongs to  (was spent_on)
--   due_on         when it falls due — for ageing        (new, nullable)
--   paid_on        when the money actually moved         (new, nullable)
--
-- The cash movement is dated `paid_on`, the P&L reads `recognised_on`, ageing
-- reads `due_on`. A NULL `paid_on` means not yet paid, so no money has moved.
--
-- `spent_on` is RENAMED rather than left in place beside `recognised_on`. Two
-- columns both meaning "when" is the exact failure this whole remediation is
-- about: one of them drifts, silently, and no one finds out for months. A rename
-- makes divergence impossible, and the compiler finds every call site.

ALTER TABLE expenses RENAME COLUMN spent_on TO recognised_on;
ALTER INDEX IF EXISTS expenses_spent_on_idx RENAME TO expenses_recognised_on_idx;

COMMENT ON COLUMN expenses.recognised_on IS
  'Which P&L period this cost belongs to. The Profit Report keys on this.';

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS due_on  date;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS paid_on date;

COMMENT ON COLUMN expenses.due_on IS
  'When the bill falls due. Nullable: most shop expenses are paid on the spot.';
COMMENT ON COLUMN expenses.paid_on IS
  'When the money actually left an account. NULL means unpaid, so no cash '
  'movement exists. Never set this to the recognition period to make the two '
  'agree — paying arrears in November means the cash left in November.';

-- Backfill `paid_on` from the cash movement each expense actually posted, not
-- from its recognition date. For the recurring arrears above those differ by up
-- to twelve weeks, and the movement is the record of when money really moved.
-- Only where no movement exists (a zero-value expense) does the recognition
-- date stand in.
UPDATE expenses e
   SET paid_on = COALESCE(
         (SELECT min(m.occurred_on)
            FROM cash_movements m
           WHERE m.source_type = 'expense' AND m.source_id = e.id),
         e.recognised_on)
 WHERE e.paid_on IS NULL;

CREATE INDEX IF NOT EXISTS expenses_paid_on_idx ON expenses (paid_on);
-- Partial: ageing only ever asks about bills that are due and not yet paid.
CREATE INDEX IF NOT EXISTS expenses_due_unpaid_idx
  ON expenses (due_on) WHERE paid_on IS NULL;

-- ----------------------------------------------------------------------------
-- The edit function learns the three dates
-- ----------------------------------------------------------------------------
-- Replaces the signature added in 20260727. The old one is dropped explicitly:
-- CREATE OR REPLACE cannot change a function's argument list, so leaving it
-- would keep a second overload alive that still writes the single-date shape.
DROP FUNCTION IF EXISTS public.update_expense_with_movement(
  uuid, date, text, text, text, bigint, jsonb, text, uuid
);

CREATE OR REPLACE FUNCTION public.update_expense_with_movement(
  p_expense_id      uuid,
  p_recognised_on   date,
  p_due_on          date,
  p_paid_on         date,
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
     SET recognised_on = p_recognised_on,
         due_on        = p_due_on,
         paid_on       = p_paid_on,
         method        = p_method,
         account       = p_account,
         note          = p_note,
         total_fils    = p_total_fils,
         updated_at    = now()
   WHERE id = p_expense_id;

  DELETE FROM expense_lines WHERE expense_id = p_expense_id;
  INSERT INTO expense_lines (expense_id, category, amount_fils, description)
  SELECT p_expense_id,
         l->>'category',
         (l->>'amount_fils')::bigint,
         NULLIF(l->>'description', '')
    FROM jsonb_array_elements(p_lines) AS l;

  DELETE FROM cash_movements
   WHERE source_type = 'expense' AND source_id = p_expense_id;

  -- No payment date means the money has not moved, so there is no movement to
  -- post. Marking an expense unpaid therefore withdraws its cash effect, which
  -- is the point: an unpaid bill belongs in payables, not in the cash log.
  IF p_total_fils > 0 AND p_paid_on IS NOT NULL THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, created_by
    ) VALUES (
      'out', p_movement_reason, p_total_fils, p_method, p_paid_on,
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
  'Edit an expense and rebuild its cash movement in one transaction. The '
  'movement is dated paid_on; a NULL paid_on posts no movement. Runs as the '
  'caller, so RLS applies. Writes an expense_edits audit row.';

GRANT EXECUTE ON FUNCTION public.update_expense_with_movement(
  uuid, date, date, date, text, text, text, bigint, jsonb, text, uuid
) TO authenticated;
