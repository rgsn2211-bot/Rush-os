-- ============================================================================
-- Rush OS — the expense audit trail outlives the expense, and cannot be edited
-- ============================================================================
--
-- 20260727 added `expense_edits` with full before/after snapshots, which makes
-- an edit COMPLETE: `to_jsonb(e)` captures every column of the expense, so the
-- previous amount, all three dates, the method, the account and the whole cash
-- movement are all there, and a column added later is captured automatically.
--
-- Verifying the other two claims found them untrue:
--
-- 1. NOT IMMUTABLE. The policy was `FOR ALL USING (is_owner)`, so the audit rows
--    could be updated or deleted by the same role that writes them. An audit
--    trail that its subject can rewrite is decoration.
--
-- 2. NOT RECOVERABLE AFTER A DELETE. `expense_edits.expense_id` cascaded on
--    delete, so `removeExpense` destroyed the entire history of the expense it
--    deleted. And `removeExpense` itself recorded nothing and was two
--    statements: it could leave the movement deleted and the expense in place.
--
-- This migration fixes both. After it, `expense_edits` is append-only, survives
-- its expense, and gains a final snapshot when an expense is deleted — so the
-- previous amounts, dates, methods and ledger movements of a deleted expense
-- are still reconstructible.

-- ----------------------------------------------------------------------------
-- 1. The trail outlives the expense
-- ----------------------------------------------------------------------------
-- An audit row describes something that happened. It must not disappear because
-- its subject did. The id is kept as a plain column: deliberately not a foreign
-- key, because the row whose history this is may legitimately be gone.
ALTER TABLE expense_edits
  DROP CONSTRAINT IF EXISTS expense_edits_expense_id_fkey;

-- ----------------------------------------------------------------------------
-- 2. What kind of event the row records
-- ----------------------------------------------------------------------------
ALTER TABLE expense_edits
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'edit'
    CHECK (kind IN ('edit', 'delete'));

COMMENT ON COLUMN expense_edits.kind IS
  'edit: before_json and after_json both describe a live expense. '
  'delete: after_json is JSON null and the expense no longer exists.';

-- A delete's after_json is JSON null, which is a value, not a missing one — so
-- the NOT NULL column constraint still holds and "no snapshot was taken" stays
-- distinguishable from "the expense ended".
ALTER TABLE expense_edits
  DROP CONSTRAINT IF EXISTS expense_edits_after_shape;
ALTER TABLE expense_edits
  ADD CONSTRAINT expense_edits_after_shape CHECK (
    (kind = 'delete' AND jsonb_typeof(after_json) = 'null')
    OR (kind = 'edit' AND jsonb_typeof(after_json) = 'object')
  );

-- ----------------------------------------------------------------------------
-- 3. Append-only
-- ----------------------------------------------------------------------------
-- Two independent locks, because they fail in different ways.
--
-- The policies cover anyone coming through the API as a logged-in user. The
-- trigger covers everything else: the service role, which bypasses RLS
-- entirely, a migration, or someone in the Supabase SQL editor. Without the
-- trigger "immutable" would mean "immutable unless you have the easy key".
DROP POLICY IF EXISTS expense_edits_owner_all ON expense_edits;

CREATE POLICY expense_edits_owner_read ON expense_edits
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'owner'
    )
  );

CREATE POLICY expense_edits_owner_append ON expense_edits
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'owner'
    )
  );

REVOKE UPDATE, DELETE ON expense_edits FROM authenticated;

CREATE OR REPLACE FUNCTION public.expense_edits_append_only()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    'expense_edits is append-only: % is not allowed', TG_OP
    USING HINT = 'Correct an expense with update_expense_with_movement, which '
                 'adds a new audit row instead of changing one.';
END;
$$;

DROP TRIGGER IF EXISTS expense_edits_append_only ON expense_edits;
CREATE TRIGGER expense_edits_append_only
  BEFORE UPDATE OR DELETE ON expense_edits
  FOR EACH ROW EXECUTE FUNCTION public.expense_edits_append_only();

-- ----------------------------------------------------------------------------
-- 4. Deleting an expense is one transaction, and leaves a record
-- ----------------------------------------------------------------------------
-- Replaces the service's two PostgREST deletes (movements, then the expense),
-- which could half-apply, and which recorded nothing at all.
--
-- SECURITY INVOKER, so the owner-only policies still decide who may do this.
CREATE OR REPLACE FUNCTION public.delete_expense_with_audit(
  p_expense_id uuid,
  p_actor      uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_before jsonb;
BEGIN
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

  -- Written BEFORE the deletes. The FK is gone, so nothing cascades it away,
  -- and if any delete below fails the whole transaction rolls back together.
  INSERT INTO expense_edits
    (expense_id, edited_by, kind, before_json, after_json)
  VALUES (p_expense_id, p_actor, 'delete', v_before, 'null'::jsonb);

  DELETE FROM cash_movements
   WHERE source_type = 'expense' AND source_id = p_expense_id;

  -- expense_lines still cascades, which is right: a line has no meaning without
  -- its expense, and the snapshot above holds every one of them.
  DELETE FROM expenses WHERE id = p_expense_id;

  RETURN p_expense_id;
END;
$$;

COMMENT ON FUNCTION public.delete_expense_with_audit IS
  'Delete an expense, its lines and its cash movement in one transaction, '
  'after writing a final before-snapshot to expense_edits. Runs as the caller, '
  'so RLS applies.';

GRANT EXECUTE ON FUNCTION public.delete_expense_with_audit(uuid, uuid)
  TO authenticated;
