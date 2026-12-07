-- ===========================================================================
-- Rush OS — production deployment bundle
--
-- GENERATED FILE. Do not edit by hand; run scripts/build-deploy-bundle.sh.
--
-- Applies the 23 migrations after 20260726 as ONE transaction.
-- Either all of them commit, or none of them do.
--
--   psql "<session-pooler-url>" -f supabase/deploy/apply-pending.sql
--
-- Safe to attempt twice: the pre-flight check below refuses to run if any of
-- these versions is already recorded, so a re-run cannot double-apply.
-- ===========================================================================

\set ON_ERROR_STOP on
\timing on

BEGIN;

-- Fail fast rather than queue behind a long-running query from the live app.
SET lock_timeout = '15s';
SET statement_timeout = '600s';

-- ---------------------------------------------------------------------------
-- Pre-flight: is this the right database, and is it in the expected state?
-- ---------------------------------------------------------------------------
DO $preflight$
DECLARE
  v_already text;
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION
      'This database has no supabase_migrations.schema_migrations table, so it '
      'is not the Rush OS Supabase project. Nothing has been applied.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20260726'
  ) THEN
    RAISE EXCEPTION
      'Migration 20260726 is not recorded as applied here. This bundle is built '
      'to run straight after it. Nothing has been applied.';
  END IF;

  SELECT string_agg(version, ', ' ORDER BY version) INTO v_already
  FROM supabase_migrations.schema_migrations
  WHERE version IN ('20260727','20260728','20260729','20260730','20260731','20260801','20260802','20260803','20260804','20260805','20260806','20260807','20260808','20260809','20260810','20260811','20260812','20260813','20260814','20260815','20260816','20260817','20260818');

  IF v_already IS NOT NULL THEN
    RAISE EXCEPTION
      'Already applied here: %. This bundle has run before, so it will not run '
      'again. Nothing has been applied.', v_already;
  END IF;

  RAISE NOTICE 'Pre-flight OK: baseline 20260726 present, 23 migrations pending.';
END $preflight$;


-- ===========================================================================
-- 1/23  20260727_expense_edit.sql
-- ===========================================================================
\echo '  [1/23] 20260727_expense_edit.sql'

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


-- ===========================================================================
-- 2/23  20260728_expense_three_dates.sql
-- ===========================================================================
\echo '  [2/23] 20260728_expense_three_dates.sql'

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


-- ===========================================================================
-- 3/23  20260729_idempotency_and_references.sql
-- ===========================================================================
\echo '  [3/23] 20260729_idempotency_and_references.sql'

-- ============================================================================
-- Rush OS — duplicate protection by reference, never by value
-- ============================================================================
--
-- THE CONSTRAINT THAT SHAPES THIS. Two card payouts of 24.565 BHD were both
-- recorded on 2026-11-24. They look like a double entry and they are not: the
-- owner checked them against the bank and both arrived. A rule that rejected
-- "same amount, same date, same channel" would have thrown away real money.
--
-- Identical values are legitimate. So duplicates are caught by identity, not by
-- resemblance, in two separate ways that answer two separate questions.
--
--   idempotency_key  "Is this the same SUBMISSION I already processed?"
--                    Generated by the form, once per attempt. A double-click, a
--                    retried request after a timeout, a bad connection — all
--                    send the same key, and the second one must change nothing.
--                    Never shown to the owner.
--
--   reference        "Is this the same PAYMENT the bank already sent me?"
--                    The bank's or platform's own reference, typed in by the
--                    owner. This is what actually distinguishes the two 24.565
--                    payouts from each other, and what would identify a genuine
--                    double entry. Optional, because the owner does not always
--                    have it, and advisory: it warns, it does not block.
--
-- Both are nullable with PARTIAL unique indexes, so every historical row (all
-- NULL) stays valid and unconstrained.

-- ----------------------------------------------------------------------------
-- Settlement payouts — the path the 24.565 pair came through
-- ----------------------------------------------------------------------------
ALTER TABLE settlement_payments
  ADD COLUMN IF NOT EXISTS reference       text,
  ADD COLUMN IF NOT EXISTS idempotency_key text;

COMMENT ON COLUMN settlement_payments.reference IS
  'The bank''s or platform''s own reference for this payment. Advisory: it is '
  'how a genuine double entry is identified. Two payouts of the same amount on '
  'the same day are NOT duplicates — see 2026-11-24.';
COMMENT ON COLUMN settlement_payments.idempotency_key IS
  'One submission attempt. A repeat of the same key must change nothing.';

CREATE UNIQUE INDEX IF NOT EXISTS settlement_payments_idempotency_key_uidx
  ON settlement_payments (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Deliberately NOT unique. The same bank reference can legitimately appear on a
-- payout and its matching commission entry, and the owner may mistype one. This
-- index exists so the application can LOOK UP a reference and warn; enforcing
-- it would re-create the problem this migration exists to avoid.
CREATE INDEX IF NOT EXISTS settlement_payments_reference_idx
  ON settlement_payments (channel, reference)
  WHERE reference IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Expenses and worker cash-outs
-- ----------------------------------------------------------------------------
-- A double-submitted expense posts a second cash movement and quietly debits
-- the account twice. Same for a cash-out, which debits the register the moment
-- the worker submits it.
ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS reference       text,
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS expenses_idempotency_key_uidx
  ON expenses (idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE register_cash_outs
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS register_cash_outs_idempotency_key_uidx
  ON register_cash_outs (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Purchase payments need no key: `payPurchase` already refuses a purchase that
-- is paid, so a second submit is rejected on the record's own state. Noted here
-- so the omission reads as deliberate rather than forgotten.


-- ===========================================================================
-- 4/23  20260730_atomic_cash_transfer.sql
-- ===========================================================================
\echo '  [4/23] 20260730_atomic_cash_transfer.sql'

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


-- ===========================================================================
-- 5/23  20260731_expense_audit_integrity.sql
-- ===========================================================================
\echo '  [5/23] 20260731_expense_audit_integrity.sql'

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


-- ===========================================================================
-- 6/23  20260801_optional_cash_count.sql
-- ===========================================================================
\echo '  [6/23] 20260801_optional_cash_count.sql'

-- ============================================================================
-- Rush OS — a till that was not counted is NULL, not zero
-- ============================================================================
--
-- `cash_counted_fils` was NOT NULL DEFAULT 0, so "I did not count the drawer"
-- and "I counted the drawer and it was empty" were stored as the same thing.
--
-- They are not the same thing, and the data says so. 33 of 125 days recorded 0.
-- On 31 of them there were no cash sales at all — counting an empty till is a
-- real answer on a day with no cash trading. Those 31 days alone generated
-- +1,246.133 BHD of "variance", which was never a shortage or an overage; it
-- was the absence of a measurement being subtracted from an expectation.
--
-- After this migration:
--   cash_counted_fils IS NULL     nothing was counted; no variance, no effect
--   cash_counted_fils = 0         the till was counted and was empty
--
-- `cash_variance_fils` becomes nullable for the same reason: a day with no
-- count has no variance. A real zero variance stays 0.
--
-- No existing row is reinterpreted. The 33 zero-count days keep their zeros
-- until the owner decides, day by day, which were counted and which were not —
-- that decision is A2 of the remediation plan and needs the owner, not a
-- migration. Guessing on their behalf is how the problem started.

ALTER TABLE daily_closings
  ALTER COLUMN cash_counted_fils DROP DEFAULT,
  ALTER COLUMN cash_counted_fils DROP NOT NULL,
  ALTER COLUMN cash_variance_fils DROP DEFAULT,
  ALTER COLUMN cash_variance_fils DROP NOT NULL;

COMMENT ON COLUMN daily_closings.cash_counted_fils IS
  'Physical cash counted in the drawer. NULL means it was not counted, which '
  'is not the same as 0 (counted and empty).';

COMMENT ON COLUMN daily_closings.cash_variance_fils IS
  'counted - expected, or NULL when nothing was counted. Reporting only: a '
  'variance never posts to the ledger on its own. Only an explicitly approved '
  'reconciliation does that.';

-- The two must agree: a variance without a count is a number with nothing
-- behind it, which is exactly what the 33 zero days produced.
ALTER TABLE daily_closings
  DROP CONSTRAINT IF EXISTS daily_closings_variance_needs_count;
ALTER TABLE daily_closings
  ADD CONSTRAINT daily_closings_variance_needs_count CHECK (
    (cash_counted_fils IS NULL AND cash_variance_fils IS NULL)
    OR (cash_counted_fils IS NOT NULL AND cash_variance_fils IS NOT NULL)
  );


-- ===========================================================================
-- 7/23  20260802_atomic_closing_approval.sql
-- ===========================================================================
\echo '  [7/23] 20260802_atomic_closing_approval.sql'

-- ============================================================================
-- Rush OS — approving a day's closing is one transaction
-- ============================================================================
--
-- Approving a closing writes, one PostgREST call at a time:
--   the reconciliation figures, the status, the register cash-in, a settlement
--   for card, one for BenefitPay, and one per delivery platform.
--
-- Eight separate writes for a normal day. A failure part-way leaves the day
-- approved with its cash in the register and some of what it is owed never
-- recorded — money booked as received against nothing owed, which is the exact
-- shape of the 556-of-557 pending settlements the audit found, arrived at by a
-- different route.
--
-- Editing an already-approved day is worse: it deletes the movement and the
-- pending settlements FIRST and re-posts afterwards, so an error in between
-- loses the day's money effects entirely while the day still reads approved.
--
-- Both paths are now single plpgsql functions. This is the "EOD approval" row
-- of the B0 table.
--
-- The settlement amounts are NOT computed here. Commission comes from each
-- platform's rate and fixed fee per order, which is business logic and lives in
-- src/services/delivery.ts; duplicating it in SQL would create a second answer
-- to the same question. The service computes the rows and passes them in, the
-- same arrangement as `update_expense_with_movement` takes its lines.

-- ----------------------------------------------------------------------------
-- Shared: post a closing's money effects
-- ----------------------------------------------------------------------------
-- Called only from the two functions below, both of which already hold the row
-- lock. Deletes first, so re-posting after an edit cannot leave the old
-- movement beside the new one.
CREATE OR REPLACE FUNCTION public.post_closing_effects(
  p_closing_id   uuid,
  p_report_date  date,
  p_cash_in_fils bigint,
  p_settlements  jsonb,
  p_actor        uuid
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_expected int;
  v_posted   int;
BEGIN
  IF jsonb_typeof(p_settlements) <> 'array' THEN
    RAISE EXCEPTION 'p_settlements must be a JSON array';
  END IF;

  DELETE FROM cash_movements
   WHERE source_type = 'daily_closing' AND source_id = p_closing_id;

  -- Only the pending ones. A settlement already reconciled into the bank is
  -- real money received; the callers refuse to touch a day that has one.
  DELETE FROM settlements
   WHERE source_closing_id = p_closing_id AND status = 'pending';

  IF p_cash_in_fils > 0 THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, created_by
    ) VALUES (
      'in', 'Cash sales — ' || p_report_date::text, p_cash_in_fils, 'Cash',
      p_report_date, false, 'register', 'daily_closing', p_closing_id, p_actor
    );
  END IF;

  INSERT INTO settlements (
    channel, platform, period_label, expected_fils, fee_fils, gross_fils,
    sales_date, source_closing_id, auto_created, created_by
  )
  SELECT s->>'channel',
         NULLIF(s->>'platform', ''),
         p_report_date::text,
         (s->>'expected_fils')::bigint,
         CASE WHEN s->>'fee_fils' IS NULL THEN NULL
              ELSE (s->>'fee_fils')::bigint END,
         CASE WHEN s->>'gross_fils' IS NULL THEN NULL
              ELSE (s->>'gross_fils')::bigint END,
         p_report_date,
         p_closing_id,
         true,
         p_actor
    FROM jsonb_array_elements(p_settlements) AS s;

  -- Every row asked for must be there. If a policy silently filtered one, the
  -- day would read as approved while owing less than it does.
  v_expected := jsonb_array_length(p_settlements);
  SELECT count(*) INTO v_posted FROM settlements
   WHERE source_closing_id = p_closing_id AND status = 'pending';
  IF v_posted <> v_expected THEN
    RAISE EXCEPTION
      'expected % settlements for this closing, found %', v_expected, v_posted;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.post_closing_effects IS
  'Internal: replace a closing''s register cash-in and pending settlements. '
  'Callers must hold the closing row lock and must have refused to proceed if '
  'any of its settlements is already received.';

-- Postgres grants EXECUTE on a new function to PUBLIC, so without this any
-- logged-in user could call it directly and skip both guards the two callers
-- above apply: the status check and the refusal to rewrite a day whose money has
-- been reconciled. The two entry points keep their explicit grants.
REVOKE EXECUTE ON FUNCTION public.post_closing_effects(
  uuid, date, bigint, jsonb, uuid
) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- Approve
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.approve_daily_closing(
  p_closing_id    uuid,
  p_expected_fils bigint,
  p_variance_fils bigint,
  p_cash_in_fils  bigint,
  p_settlements   jsonb,
  p_reviewer      uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_date   date;
  v_status text;
BEGIN
  SELECT report_date, status INTO v_date, v_status
    FROM daily_closings WHERE id = p_closing_id FOR UPDATE;

  IF v_date IS NULL THEN
    RAISE EXCEPTION 'Closing not found';
  END IF;
  -- Holding the lock before this check is the point: two approvals of the same
  -- day can no longer both pass it and both post the money.
  IF v_status <> 'needs_review' THEN
    RAISE EXCEPTION 'Closing is not pending review';
  END IF;

  UPDATE daily_closings
     SET cash_expected_fils = p_expected_fils,
         cash_variance_fils = p_variance_fils,
         status             = 'approved',
         reviewed_by        = p_reviewer,
         reviewed_at        = now(),
         updated_at         = now()
   WHERE id = p_closing_id;

  PERFORM public.post_closing_effects(
    p_closing_id, v_date, p_cash_in_fils, p_settlements, p_reviewer);

  RETURN p_closing_id;
END;
$$;

COMMENT ON FUNCTION public.approve_daily_closing IS
  'Approve a closing and post its money effects in one transaction: the '
  'reconciliation, the status, the register cash-in and every pending '
  'settlement. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.approve_daily_closing(
  uuid, bigint, bigint, bigint, jsonb, uuid
) TO authenticated;

-- ----------------------------------------------------------------------------
-- Edit
-- ----------------------------------------------------------------------------
-- p_figures carries the closing's own columns; p_delivery_lines replaces the
-- per-platform rows. p_repost says whether the day was approved and so must
-- have its money effects rebuilt.
CREATE OR REPLACE FUNCTION public.update_daily_closing_with_effects(
  p_closing_id     uuid,
  p_figures        jsonb,
  p_expected_fils  bigint,
  p_variance_fils  bigint,
  p_delivery_lines jsonb,
  p_repost         boolean,
  p_cash_in_fils   bigint,
  p_settlements    jsonb,
  p_actor          uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_date   date;
  v_status text;
BEGIN
  SELECT report_date, status INTO v_date, v_status
    FROM daily_closings WHERE id = p_closing_id FOR UPDATE;

  IF v_date IS NULL THEN
    RAISE EXCEPTION 'Closing not found';
  END IF;
  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'Cannot edit a rejected closing';
  END IF;

  -- Re-checked here, under the lock, even though the service checks it too: a
  -- reconciliation confirmed between the read and the write would otherwise
  -- have its bank credit left pointing at a settlement this call deletes.
  IF EXISTS (
    SELECT 1 FROM settlements
     WHERE source_closing_id = p_closing_id AND status <> 'pending'
  ) THEN
    RAISE EXCEPTION
      'This day''s money has already been reconciled. Undo the reconciliation '
      'before editing this closing.';
  END IF;

  UPDATE daily_closings
     SET total_orders          = (p_figures->>'total_orders')::int,
         discount_fils         = (p_figures->>'discount_fils')::bigint,
         cash_sales_fils       = (p_figures->>'cash_sales_fils')::bigint,
         cash_orders           = (p_figures->>'cash_orders')::int,
         card_sales_fils       = (p_figures->>'card_sales_fils')::bigint,
         card_orders           = (p_figures->>'card_orders')::int,
         benefitpay_sales_fils = (p_figures->>'benefitpay_sales_fils')::bigint,
         benefitpay_orders     = (p_figures->>'benefitpay_orders')::int,
         delivery_sales_fils   = (p_figures->>'delivery_sales_fils')::bigint,
         gross_sales_fils      = (p_figures->>'gross_sales_fils')::bigint,
         cash_counted_fils     = CASE
           WHEN p_figures->>'cash_counted_fils' IS NULL THEN NULL
           ELSE (p_figures->>'cash_counted_fils')::bigint END,
         cash_expected_fils    = p_expected_fils,
         cash_variance_fils    = p_variance_fils,
         notes                 = NULLIF(p_figures->>'notes', ''),
         updated_at            = now()
   WHERE id = p_closing_id;

  DELETE FROM daily_closing_delivery_lines WHERE closing_id = p_closing_id;
  INSERT INTO daily_closing_delivery_lines
    (closing_id, platform_id, sales_fils, orders)
  SELECT p_closing_id,
         (l->>'platform_id')::uuid,
         (l->>'sales_fils')::bigint,
         (l->>'orders')::int
    FROM jsonb_array_elements(p_delivery_lines) AS l;

  IF p_repost THEN
    PERFORM public.post_closing_effects(
      p_closing_id, v_date, p_cash_in_fils, p_settlements, p_actor);
  END IF;

  RETURN p_closing_id;
END;
$$;

COMMENT ON FUNCTION public.update_daily_closing_with_effects IS
  'Edit a closing''s figures and delivery lines, and rebuild its money effects '
  'when it was already approved, in one transaction. Refuses a day whose money '
  'has been reconciled. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.update_daily_closing_with_effects(
  uuid, jsonb, bigint, bigint, jsonb, boolean, bigint, jsonb, uuid
) TO authenticated;


-- ===========================================================================
-- 8/23  20260803_dated_balance_check.sql
-- ===========================================================================
\echo '  [8/23] 20260803_dated_balance_check.sql'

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


-- ===========================================================================
-- 9/23  20260804_inventory_cost_history.sql
-- ===========================================================================
\echo '  [9/23] 20260804_inventory_cost_history.sql'

-- ============================================================================
-- Rush OS — inventory_cost_history: how each item's average cost got where it is
-- ============================================================================
--
-- Nothing records this today. The weighted-average cost is DERIVED on read as
-- `stock_value_fils / stock_base_qty`, and every writer mutates those two
-- columns in place, so an item's average has no history at all: there is no way
-- to see which purchase moved it, by how much, or what it was before.
--
-- That is why the audit could identify four unit-conversion and data-entry
-- errors only by re-deriving averages from purchase lines — and why three items
-- have averages that are IMPOSSIBLE from their purchases alone (Vanila Powder
-- at 6.5375 against a highest-ever purchase of 6.1000; LowFat Milk 0.4787
-- against 0.4125; cling film 385.667 against 366.667). Those came from
-- `reconcileCount` revaluing stock in place, which leaves no trace whatsoever.
--
-- One row per stock movement, written in the same breath as the movement:
--   * qty_delta / value_delta  — what this event changed
--   * qty_after / value_after  — the position it left behind
--   * avg_after                — the average that position implies
--
-- `qty_before` and `value_before` are deliberately NOT stored: they are the
-- previous row's `*_after`, and storing both invites the two to disagree. The
-- breakdown panel reads rows in order and shows "average before" from the row
-- before, so the running average always reconciles or visibly does not.
--
-- Negative `qty_after` is allowed: stock genuinely goes negative (POS sales and
-- waste consume past zero and raise an alert), and a ledger that could not
-- represent the real position would be useless for finding out why.
-- ============================================================================

CREATE TABLE inventory_cost_history (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  /*
   * Insertion order, and the ONLY order the chain may be read in.
   *
   * Not `created_at`: inside one transaction `now()` is the transaction's start
   * time, so a reversal and its replacement — which must be written together —
   * get the SAME timestamp, and the order would fall through to a random uuid.
   * The panel's running average would then appear broken at exactly the moment
   * atomicity was added. (Caught by a test, not by review.)
   *
   * Not `occurred_on` either: that is the BUSINESS date, and a backdated
   * movement (a count of last month's shelves, booked to last month) records
   * the position as it stood when it was APPLIED. Sorting by business date
   * would put its `qty_after` before movements it already includes.
   *
   * So: business date is an attribute, insertion order is the chain. A
   * backdated row therefore shows visibly out of date order, which is
   * informative rather than wrong.
   */
  seq               bigserial NOT NULL,
  inventory_item_id uuid NOT NULL REFERENCES inventory_items (id) ON DELETE CASCADE,

  -- The BUSINESS date of the movement, not when the row was written: a count of
  -- last month's shelves books to last month (see effective_on on counts and
  -- waste), and a POS import to its report date.
  occurred_on       date NOT NULL,

  /*
   * What moved the stock.
   *
   * 'purchase'         stock landed from a receipt (the rows the breakdown is for)
   * 'purchase_reverse' a purchase was voided or edited, taking its stock back
   * 'count'            a physical count reconciled on-hand (and REVALUED it)
   * 'waste'            an approved waste consumed stock
   * 'pos_import'       recipe deductions from a Sales-By-Item import
   * 'opening'          the position before this ledger existed (backfill only)
   */
  source_type       text NOT NULL CHECK (source_type IN (
                      'purchase', 'purchase_reverse', 'count', 'waste',
                      'pos_import', 'opening')),
  -- The record that caused it. Null only for 'opening', which has no record.
  source_id         uuid,

  -- Signed change. Positive = stock in, negative = stock out.
  qty_delta         numeric NOT NULL,
  value_delta       bigint  NOT NULL,

  -- The position this movement left. Both may be negative.
  qty_after         numeric NOT NULL,
  value_after       bigint  NOT NULL,
  /*
   * The weighted average after the movement, in fils per base unit.
   *
   * Stored rather than derived because `qty_after` can be zero (and then the
   * average is not a quotient at all) and because this is the figure the owner
   * is being shown — it must not silently change if the derivation does.
   * numeric: a unit cost is routinely a fraction of a fil (milk at 0.54
   * fils/ml), and rounding it here would be a large relative error.
   */
  avg_after         numeric,

  /*
   * Per-purchase-unit cost as entered, for the breakdown's "converted cost per
   * base unit" column. Purchases only; null elsewhere.
   */
  unit_cost_fils    numeric,
  note              text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- The panel reads one item in `seq` order, which is already total — so a paged
-- read is safe without a further tiebreaker (see paged.ts).
CREATE INDEX inventory_cost_history_item_idx
  ON inventory_cost_history (inventory_item_id, seq);
CREATE INDEX inventory_cost_history_source_idx
  ON inventory_cost_history (source_type, source_id);

ALTER TABLE inventory_cost_history ENABLE ROW LEVEL SECURITY;

-- Same audience as the usage ledger: the owner, and the POS Manager who may see
-- cost data. Workers get NO policy — cost is owner data (CLAUDE.md).
CREATE POLICY inventory_cost_history_owner_all ON inventory_cost_history
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

CREATE POLICY inventory_cost_history_pos_manager_all ON inventory_cost_history
  FOR ALL USING (is_pos_manager()) WITH CHECK (is_pos_manager());

-- A worker's submissions (waste, counts) move stock, and the movement has to be
-- recorded when it is approved — but approval is an owner action, so no worker
-- policy is needed. Receiving stock as a worker does NOT move stock (it waits
-- for approval), so there is nothing for a worker to write here either.

COMMENT ON TABLE inventory_cost_history IS
  'One row per stock movement: what it changed, the position it left, and the '
  'weighted average that position implies. The audit trail behind each item''s '
  'cost, which did not exist while stock_value_fils was only ever overwritten.';

-- ----------------------------------------------------------------------------
-- Backfill: what is honestly reconstructible, and nothing more
-- ----------------------------------------------------------------------------
--
-- Purchases and consumption can be replayed from `purchase_items` and
-- `inventory_usage`. What CANNOT be replayed is `reconcileCount`, which revalued
-- stock in place without recording the value it wrote — the very gap that makes
-- three items' averages impossible to explain. So the backfill does not pretend
-- to a running position: it writes each movement's own delta, leaves
-- qty_after/value_after/avg_after NULL where they are not knowable, and marks
-- the starting position 'opening'.
--
-- A NULL avg_after is the honest answer and the panel labels those rows
-- "pre-history". Computing one would mean inventing the figure the audit was
-- unable to derive.

ALTER TABLE inventory_cost_history
  ALTER COLUMN qty_after   DROP NOT NULL,
  ALTER COLUMN value_after DROP NOT NULL;

COMMENT ON COLUMN inventory_cost_history.qty_after IS
  'Position after the movement. NULL only on backfilled rows, where the running '
  'position is not reconstructible because counts revalued stock in place.';

-- 1. Every received purchase line, as a 'purchase' movement on its receipt date.
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, unit_cost_fils, note)
SELECT
  pi.inventory_item_id,
  coalesce(p.received_on, p.purchased_on),
  'purchase',
  p.id,
  pi.base_qty,
  pi.line_total_fils,
  pi.unit_cost_fils,
  'backfilled from purchase_items'
FROM purchase_items pi
JOIN purchases p ON p.id = pi.purchase_id
WHERE p.status = 'approved';

-- 2. Every consumption already in the usage ledger, aggregated per item per
--    source: the ledger holds one row per product per item, and the stock
--    movement they share is their sum.
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, note)
SELECT
  u.inventory_item_id,
  u.occurred_on,
  u.source_type,
  u.source_id,
  -SUM(u.qty_base),
  -SUM(u.cogs_fils),
  'backfilled from inventory_usage'
FROM inventory_usage u
GROUP BY u.inventory_item_id, u.occurred_on, u.source_type, u.source_id;

-- 3. The gap between those movements and the position actually on the books,
--    as one 'opening' row per item. This is where seeded opening stock and
--    every count revaluation ended up — unexplained by construction, which is
--    the point: it is the size of what this ledger exists to stop losing.
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, qty_after, value_after, avg_after, note)
SELECT
  i.id,
  -- Dated before any recorded movement so it sorts first in the panel.
  coalesce((SELECT min(h.occurred_on) - 1
              FROM inventory_cost_history h
             WHERE h.inventory_item_id = i.id),
           i.created_at::date),
  'opening',
  NULL,
  i.stock_base_qty - coalesce(m.qty_delta, 0),
  i.stock_value_fils - coalesce(m.value_delta, 0),
  NULL, NULL, NULL,
  'opening position and any count revaluation — not reconstructible'
FROM inventory_items i
LEFT JOIN (
  SELECT inventory_item_id,
         sum(qty_delta)   AS qty_delta,
         sum(value_delta) AS value_delta
    FROM inventory_cost_history
   GROUP BY inventory_item_id
) m ON m.inventory_item_id = i.id
WHERE i.stock_base_qty - coalesce(m.qty_delta, 0) <> 0
   OR i.stock_value_fils - coalesce(m.value_delta, 0) <> 0;

-- ----------------------------------------------------------------------------
-- Put the backfilled rows in business-date order
-- ----------------------------------------------------------------------------
--
-- The three INSERTs above ran in dependency order, not chronological order —
-- the 'opening' row has to be computed from the others, so it was written last
-- and would otherwise sort last. `seq` is the chain's order, so it has to be
-- corrected before anything reads it. Live rows written from here on get their
-- order from insertion, which is the order they happened in.

WITH ordered AS (
  SELECT id,
         row_number() OVER (
           ORDER BY inventory_item_id, occurred_on, source_type, id
         ) AS n
    FROM inventory_cost_history
)
UPDATE inventory_cost_history h
   SET seq = ordered.n
  FROM ordered
 WHERE ordered.id = h.id;

-- Keep the sequence ahead of the renumbered rows, or the first live insert
-- collides with a backfilled seq and the chain interleaves wrongly.
SELECT setval(
  pg_get_serial_sequence('inventory_cost_history', 'seq'),
  coalesce((SELECT max(seq) FROM inventory_cost_history), 0) + 1,
  false
);


-- ===========================================================================
-- 10/23  20260805_atomic_purchase_edit.sql
-- ===========================================================================
\echo '  [10/23] 20260805_atomic_purchase_edit.sql'

-- ============================================================================
-- Rush OS — editing a purchase is one transaction
-- ============================================================================
--
-- Editing an approved purchase writes, one PostgREST call at a time:
--
--   per existing line:  un-land stock          (2 writes each)
--                       delete the payment movement
--                       delete the line items
--                       insert the new line items
--                       update the header
--   per new line:       land stock             (2 writes each)
--                       post the payment movement
--
-- A three-line purchase is seventeen separate writes. The order is forced: the
-- old effects have to come off before the new ones go on, so a failure in the
-- middle leaves the purchase with its OLD stock removed and its NEW stock not
-- yet added, and its payment deleted and not re-posted. The goods are on the
-- shelf and the books say they are not.
--
-- This is the "Purchase correction" row of the B0 table — reversing purchase +
-- replacement + stock + cost history — and it is also the reason
-- `inventory_cost_history` had to exist first: the same function must write the
-- stock position and the row that explains it, or the panel's running average
-- goes out of step with the item the first time an edit half-fails.
--
-- Business logic stays in TypeScript, as with `update_daily_closing_with_effects`:
-- the unit conversion (purchase units -> base units), the line rounding and the
-- "paid means a movement exists" rule are computed in src/services/purchases.ts
-- and passed in. What is NOT passed in is the resulting stock position. A
-- weighted-average receipt is a signed DELTA on quantity and value, so the
-- function reads the position under its own row lock and adds to it. The app
-- cannot do that: it reads, computes, writes, and a concurrent POS import
-- landing between the read and the write would be overwritten wholesale.

-- ----------------------------------------------------------------------------
-- Shared: apply one signed stock movement and record it
-- ----------------------------------------------------------------------------
-- The SQL counterpart of `adjustStock` + `insertCostHistory`, with the position
-- read under a row lock instead of in a separate round trip.
--
-- `p_refresh_last_cost` mirrors landStock: refresh the item's fallback unit cost
-- only when the resulting position is clean. A reversal passes false — the
-- average before the receipt is not recoverable from the current state, and a
-- fallback derived from a reversed position would cost future shortfalls at a
-- rate that was never real.
CREATE OR REPLACE FUNCTION public.apply_stock_delta(
  p_item_id           uuid,
  p_qty_delta         numeric,
  p_value_delta       bigint,
  p_source_type       text,
  p_source_id         uuid,
  p_occurred_on       date,
  p_unit_cost_fils    numeric,
  p_note              text,
  p_refresh_last_cost boolean
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_qty_before   numeric;
  v_value_before bigint;
  v_qty_after    numeric;
  v_value_after  bigint;
BEGIN
  -- FOR UPDATE is the whole point: two movements on the same item now queue
  -- instead of both reading the same position and the later one erasing the
  -- earlier one's effect.
  SELECT stock_base_qty, stock_value_fils
    INTO v_qty_before, v_value_before
    FROM inventory_items WHERE id = p_item_id FOR UPDATE;

  -- Silent skip, matching landStock/unlandStock, which return early on a
  -- missing item. A deleted item is soft-deleted (status 'voided') and still
  -- present, so this is the genuinely-gone case.
  IF v_qty_before IS NULL THEN
    RETURN;
  END IF;

  v_qty_after   := v_qty_before + p_qty_delta;
  v_value_after := v_value_before + p_value_delta;

  UPDATE inventory_items
     SET stock_base_qty   = v_qty_after,
         stock_value_fils = v_value_after,
         last_unit_cost_fils = CASE
           WHEN p_refresh_last_cost AND v_qty_after > 0 AND v_value_after > 0
             THEN v_value_after::numeric / v_qty_after
           ELSE last_unit_cost_fils
         END
   WHERE id = p_item_id;

  INSERT INTO inventory_cost_history (
    inventory_item_id, occurred_on, source_type, source_id,
    qty_delta, value_delta, qty_after, value_after, avg_after,
    unit_cost_fils, note
  ) VALUES (
    p_item_id, p_occurred_on, p_source_type, p_source_id,
    p_qty_delta, p_value_delta, v_qty_after, v_value_after,
    -- One rule for the average, the same one as avgAfterFils: null at zero
    -- quantity (there is no average of nothing), and a real quotient on a
    -- negative position (the rate the shortfall is carried at).
    CASE WHEN v_qty_after = 0 THEN NULL
         ELSE v_value_after::numeric / v_qty_after END,
    p_unit_cost_fils, p_note
  );
END;
$$;

COMMENT ON FUNCTION public.apply_stock_delta IS
  'Internal: add a signed quantity/value delta to an item under a row lock and '
  'append the matching inventory_cost_history row. Callers supply the delta; '
  'the position is read here so two concurrent movements cannot overwrite each '
  'other.';

-- Postgres grants EXECUTE to PUBLIC on a new function. Without this revoke any
-- logged-in user could move stock and write its history row directly, skipping
-- every guard the entry points apply — and RLS on inventory_items would not
-- stop a worker, who is allowed to update it on a receive.
REVOKE EXECUTE ON FUNCTION public.apply_stock_delta(
  uuid, numeric, bigint, text, uuid, date, numeric, text, boolean
) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- Edit a purchase
-- ----------------------------------------------------------------------------
-- p_lines is the replacement line set, each element:
--   { inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
--     line_total_fils, expiry_date }
--
-- Whether stock moves is decided HERE from the locked status, not passed in: a
-- purchase approved between the service's read and this call would otherwise
-- have its edit applied with no stock effect at all.
CREATE OR REPLACE FUNCTION public.update_purchase_with_effects(
  p_purchase_id  uuid,
  p_supplier_id  uuid,
  p_purchased_on date,
  p_is_paid      boolean,
  p_paid_method  text,
  p_paid_on      date,
  p_due_date     date,
  p_total_fils   bigint,
  p_lines        jsonb,
  p_edited_on    date,
  p_actor        uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_status   text;
  v_landed   boolean;
  v_line     record;
  v_expected int;
  v_inserted int;
BEGIN
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'A purchase must have at least one line';
  END IF;

  SELECT status INTO v_status
    FROM purchases WHERE id = p_purchase_id FOR UPDATE;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'Purchase not found';
  END IF;
  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'Cannot edit a voided purchase';
  END IF;

  -- Only an approved purchase ever moved stock.
  v_landed := v_status = 'approved';

  -- 1. Take the old lines back out of stock.
  IF v_landed THEN
    FOR v_line IN
      SELECT inventory_item_id, base_qty, line_total_fils
        FROM purchase_items WHERE purchase_id = p_purchase_id
    LOOP
      PERFORM public.apply_stock_delta(
        v_line.inventory_item_id,
        -v_line.base_qty,
        -v_line.line_total_fils,
        -- Its own source type, not a negative 'purchase': the breakdown panel
        -- ranks purchase prices, and a reversal is not a price.
        'purchase_reverse',
        p_purchase_id,
        p_edited_on,
        NULL,
        'replaced by an edit',
        false
      );
    END LOOP;
  END IF;

  -- 2. Remove any payment movement (approved-and-paid, or a worker cash
  --    purchase). Re-posted below if the edit is still paid.
  DELETE FROM cash_movements
   WHERE source_type = 'purchase_payment' AND source_id = p_purchase_id;

  -- 3. Replace the lines.
  DELETE FROM purchase_items WHERE purchase_id = p_purchase_id;

  INSERT INTO purchase_items (
    purchase_id, inventory_item_id, purchase_qty, base_qty,
    unit_cost_fils, line_total_fils, expiry_date
  )
  SELECT p_purchase_id,
         (l->>'inventory_item_id')::uuid,
         (l->>'purchase_qty')::numeric,
         (l->>'base_qty')::numeric,
         (l->>'unit_cost_fils')::bigint,
         (l->>'line_total_fils')::bigint,
         CASE WHEN NULLIF(l->>'expiry_date', '') IS NULL THEN NULL
              ELSE (l->>'expiry_date')::date END
    FROM jsonb_array_elements(p_lines) AS l;

  -- Every line asked for must be there. If a policy silently filtered one, the
  -- header total would describe goods the purchase no longer lists.
  v_expected := jsonb_array_length(p_lines);
  SELECT count(*) INTO v_inserted
    FROM purchase_items WHERE purchase_id = p_purchase_id;
  IF v_inserted <> v_expected THEN
    RAISE EXCEPTION 'expected % purchase lines, found %', v_expected, v_inserted;
  END IF;

  -- 4. Header.
  UPDATE purchases
     SET supplier_id  = p_supplier_id,
         purchased_on = p_purchased_on,
         is_paid      = p_is_paid,
         paid_method  = p_paid_method,
         paid_on      = p_paid_on,
         due_date     = p_due_date,
         total_fils   = p_total_fils,
         updated_at   = now()
   WHERE id = p_purchase_id;

  -- 5. Land the new lines.
  IF v_landed THEN
    FOR v_line IN
      SELECT inventory_item_id, base_qty, line_total_fils, unit_cost_fils
        FROM purchase_items WHERE purchase_id = p_purchase_id
    LOOP
      PERFORM public.apply_stock_delta(
        v_line.inventory_item_id,
        v_line.base_qty,
        v_line.line_total_fils,
        'purchase',
        p_purchase_id,
        p_edited_on,
        v_line.unit_cost_fils,
        NULL,
        true
      );
    END LOOP;
  END IF;

  -- 6. Re-post the payment. Guarded in the service by assertPayable, and again
  --    here: "paid" with nothing posted is the permanent-payable defect.
  IF p_is_paid AND p_paid_method IS NOT NULL AND p_total_fils > 0 THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, created_by
    ) VALUES (
      'out', 'Purchase payment', p_total_fils,
      CASE WHEN p_paid_method = 'cash' THEN 'Cash' ELSE 'Bank transfer' END,
      COALESCE(p_paid_on, p_edited_on),
      false,
      CASE WHEN p_paid_method = 'cash' THEN 'register' ELSE 'bank' END,
      'purchase_payment', p_purchase_id, p_actor
    );
  ELSIF p_is_paid THEN
    RAISE EXCEPTION
      'A paid purchase needs a payment method and a non-zero total';
  END IF;

  RETURN p_purchase_id;
END;
$$;

COMMENT ON FUNCTION public.update_purchase_with_effects IS
  'Edit a purchase and rebuild its effects in one transaction: un-land the old '
  'lines, replace them, update the header, re-land the new lines and re-post '
  'the payment. Decides from the locked status whether stock moves. Runs as the '
  'caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.update_purchase_with_effects(
  uuid, uuid, date, boolean, text, date, date, bigint, jsonb, date, uuid
) TO authenticated;


-- ===========================================================================
-- 11/23  20260806_cost_restatement.sql
-- ===========================================================================
\echo '  [11/23] 20260806_cost_restatement.sql'

-- ============================================================================
-- Rush OS — retroactive fixed-cost restatement (B3-2)
-- ============================================================================
--
-- `effectiveUnitCostFils` is evaluated at consumption time and frozen into
-- `inventory_usage.cogs_fils`. Changing an item's `costing_method` or
-- `default_cost_fils` therefore affects only FUTURE deductions, so a wrong
-- average permanently mis-costs every past sale — and the audit found seven
-- items with wrong averages, three of them above their own highest-ever
-- purchase price, which no sequence of purchases can produce.
--
-- A restatement re-costs a chosen item over a chosen period at a chosen rate,
-- reversibly, without losing what the consumption actually cost at the time.
--
-- Three columns are added to `inventory_usage` rather than rewriting
-- `cogs_fils`:
--
--   original_cogs_fils  what it cost at the time. Written ONCE, by the first
--                       restatement to touch the row, and never overwritten —
--                       so any number of corrections can compose and a full
--                       reversal always lands back on it exactly.
--   restated_cogs_fils  what it costs now, or NULL if nothing restates it.
--   restatement_id      which restatement currently owns it.
--
-- Reports read `COALESCE(restated_cogs_fils, cogs_fils)` — one source of truth.
-- The difference is surfaced as a reconciliation line and NEVER subtracted
-- again (requirement 7): the restated cost already carries the whole effect.
--
-- Inventory valuation is untouched. `stock_value_fils` keeps the actual cost: a
-- restatement moves the P&L, never the balance sheet.

-- ----------------------------------------------------------------------------
-- cost_restatements
-- ----------------------------------------------------------------------------
CREATE TABLE cost_restatements (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  /*
   * Priority. The rule for what a row costs is "the highest-seq APPLIED
   * restatement whose item and period cover it, else its original cost" — and
   * that single rule is what makes overlapping restatements and out-of-order
   * reversal work. Reverse the middle of three and the rows it owned fall back
   * to the next-highest one that still covers them, with no stale snapshot to
   * restore and nothing to recompute by hand.
   *
   * Not created_at: restatements applied in one transaction would tie, exactly
   * as the cost-history chain did.
   */
  seq               bigserial NOT NULL,

  inventory_item_id uuid NOT NULL REFERENCES inventory_items (id) ON DELETE RESTRICT,

  -- What the item was costed on before, and what this restatement costs it on.
  -- Only the two methods that exist (ADR 0001): no FIFO, no standard cost.
  from_method       text NOT NULL CHECK (from_method IN ('weighted_average', 'fixed')),
  to_method         text NOT NULL CHECK (to_method   IN ('weighted_average', 'fixed')),

  -- numeric, not bigint: a unit RATE may be fractional fils (milk 0.54/ml,
  -- lids 5.33/pc). Only the line totals derived from it are whole fils.
  old_rate_fils     numeric NOT NULL CHECK (old_rate_fils >= 0),
  new_rate_fils     numeric NOT NULL CHECK (new_rate_fils >= 0),

  /*
   * Both dates are concrete, never null, even when the owner asked for "all
   * history": they are resolved from the item's own earliest usage row at the
   * moment of applying. A stored "null means everything" would quietly widen
   * every time a new row was imported with an older report date, and the
   * restatement's scope would stop being the scope the owner approved.
   */
  period_from       date NOT NULL,
  period_to         date NOT NULL,
  CHECK (period_to >= period_from),

  status            text NOT NULL DEFAULT 'applied'
                      CHECK (status IN ('preview', 'applied', 'reversed')),

  /*
   * Whether applying also switched the item itself to fixed costing at this
   * rate, so consumption from now on agrees with the restated past. Recorded
   * because reversing has to decide whether to put the method back.
   */
  set_item_fixed    boolean NOT NULL DEFAULT false,
  prev_method       text,
  prev_default_cost numeric,

  note              text,
  created_by        uuid REFERENCES auth.users (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  applied_at        timestamptz,
  reversed_at       timestamptz
);

CREATE INDEX cost_restatements_item_idx
  ON cost_restatements (inventory_item_id, seq);
-- The lookup the recompute rule makes for every row it re-derives.
CREATE INDEX cost_restatements_scope_idx
  ON cost_restatements (inventory_item_id, period_from, period_to)
  WHERE status = 'applied';

COMMENT ON TABLE cost_restatements IS
  'One retroactive re-costing of one item over one period. Nothing writes '
  'status ''preview'': a preview is computed from the ledger at the moment of '
  'applying, because a saved one goes stale the next time anything is imported.';

-- ----------------------------------------------------------------------------
-- restatement_rows — which restatements have touched which usage rows
-- ----------------------------------------------------------------------------
-- The audit trail, kept for every application including superseded ones, so
-- "what did this restatement actually change?" is answerable after it has been
-- reversed or overridden. The LIVE answer comes from the recompute rule, not
-- from here.
CREATE TABLE restatement_rows (
  restatement_id   uuid NOT NULL REFERENCES cost_restatements (id) ON DELETE CASCADE,
  usage_id         uuid NOT NULL REFERENCES inventory_usage (id) ON DELETE CASCADE,
  -- What the row cost immediately before this restatement was applied: its
  -- original cost, or whatever an earlier restatement had made of it.
  cogs_before_fils bigint NOT NULL,
  cogs_after_fils  bigint NOT NULL,
  PRIMARY KEY (restatement_id, usage_id)
);

CREATE INDEX restatement_rows_usage_idx ON restatement_rows (usage_id);

-- ----------------------------------------------------------------------------
-- inventory_usage: three additive columns
-- ----------------------------------------------------------------------------
ALTER TABLE inventory_usage
  ADD COLUMN original_cogs_fils bigint,
  ADD COLUMN restated_cogs_fils bigint,
  -- RESTRICT, not SET NULL: a restatement is reversed, never deleted. Were one
  -- deleted, SET NULL would leave every row it owned carrying a restated figure
  -- with nothing explaining it, and the reports would show a corrected cost no
  -- record accounts for.
  ADD COLUMN restatement_id     uuid REFERENCES cost_restatements (id) ON DELETE RESTRICT;

-- The two restatement columns describe one fact and must agree. Without this a
-- half-reversal could leave a restated figure owned by nothing, or an owner
-- with no figure.
ALTER TABLE inventory_usage
  ADD CONSTRAINT inventory_usage_restatement_pair CHECK (
    (restatement_id IS NULL) = (restated_cogs_fils IS NULL)
  ),
  -- A restated row must know what it originally cost, or a reversal has
  -- nothing to return to.
  ADD CONSTRAINT inventory_usage_restated_has_original CHECK (
    restatement_id IS NULL OR original_cogs_fils IS NOT NULL
  );

CREATE INDEX inventory_usage_restatement_idx ON inventory_usage (restatement_id)
  WHERE restatement_id IS NOT NULL;

COMMENT ON COLUMN inventory_usage.original_cogs_fils IS
  'What this consumption cost when it happened. Written once by the first '
  'restatement to touch the row and never overwritten, so corrections compose '
  'and a full reversal returns to it exactly. NULL means never restated.';
COMMENT ON COLUMN inventory_usage.restated_cogs_fils IS
  'What it costs now. Reports read COALESCE(restated_cogs_fils, cogs_fils).';

-- ----------------------------------------------------------------------------
-- RLS — owner only
-- ----------------------------------------------------------------------------
-- Not the POS manager: a restatement moves the P&L, and the POS manager is
-- explicitly kept out of profit data (CLAUDE.md). They may see and fix item
-- COST, which is how a wrong rate gets corrected going forward; re-costing
-- closed periods is the owner's.
ALTER TABLE cost_restatements ENABLE ROW LEVEL SECURITY;
ALTER TABLE restatement_rows  ENABLE ROW LEVEL SECURITY;

CREATE POLICY cost_restatements_owner_all ON cost_restatements
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());
CREATE POLICY restatement_rows_owner_all ON restatement_rows
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

-- ----------------------------------------------------------------------------
-- The rule: which restatement governs a row?
-- ----------------------------------------------------------------------------
-- The ONE place the question is answered. Three callers share it — apply,
-- reverse, and the trigger below — so they cannot drift into disagreeing about
-- what a row costs.
--
-- SECURITY DEFINER because the trigger fires for whoever writes the row, and
-- the POS manager processes POS imports while `cost_restatements` is owner-only
-- (a restatement moves the P&L). Without this, a POS import run by the POS
-- manager would silently land un-restated rows in a restated period. It exposes
-- nothing new: it returns a unit cost for an item, which the POS manager may
-- already see.
CREATE OR REPLACE FUNCTION public.covering_restatement(
  p_item uuid,
  p_date date
) RETURNS TABLE (restatement_id uuid, rate_fils numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
-- pg_temp LAST, not omitted. Postgres searches the temporary schema FIRST
-- unless it is named, so `SET search_path = public` alone would let any
-- authenticated caller create a temp table called `cost_restatements` and
-- have this definer-rights function read it instead. Naming pg_temp at the
-- end puts it after public, where it can shadow nothing.
SET search_path = public, pg_temp
AS $$
  SELECT id, new_rate_fils
    FROM cost_restatements
   WHERE inventory_item_id = p_item
     AND status = 'applied'
     AND p_date BETWEEN period_from AND period_to
   ORDER BY seq DESC
   LIMIT 1;
$$;

COMMENT ON FUNCTION public.covering_restatement IS
  'The applied restatement in force for one item on one date — the highest-seq '
  'one whose period covers it, or no row. The single rule shared by apply, '
  'reverse and the inventory_usage trigger.';

GRANT EXECUTE ON FUNCTION public.covering_restatement(uuid, date) TO authenticated;

-- ----------------------------------------------------------------------------
-- Every usage row picks up the rule as it is written
-- ----------------------------------------------------------------------------
-- A BEFORE trigger, not an AFTER one: it sets the columns on NEW instead of
-- issuing an UPDATE, so there is no recursion and no second write.
--
-- Without this, three ordinary things would silently escape an applied
-- restatement:
--
--   * a POS import whose report date falls inside a restated period, uploaded
--     later (imports are routinely a few days behind);
--   * a count or waste EDIT, which deletes its ledger rows and re-inserts
--     them — the replacements would arrive un-restated;
--   * a partial loss reclassification, which SPLITS a row in two and leaves
--     the new half with no restatement at all, so the parent's restated figure
--     would still cover the whole original quantity and the period would be
--     over-costed.
--
-- With it, `restated_cogs_fils` and `restatement_id` are derived columns that
-- nothing outside these functions may set, and the rule holds for every row
-- however it got there.
CREATE OR REPLACE FUNCTION public.set_usage_restatement()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_rid  uuid;
  v_rate numeric;
BEGIN
  SELECT restatement_id, rate_fils INTO v_rid, v_rate
    FROM public.covering_restatement(NEW.inventory_item_id, NEW.occurred_on);

  IF v_rid IS NULL THEN
    NEW.restated_cogs_fils := NULL;
    NEW.restatement_id     := NULL;
  ELSE
    -- Write-once, here too: a row split off a restated one arrives with its
    -- share of the original cost already apportioned, and must keep it.
    NEW.original_cogs_fils := coalesce(NEW.original_cogs_fils, NEW.cogs_fils);
    NEW.restated_cogs_fils := round(NEW.qty_base * v_rate);
    NEW.restatement_id     := v_rid;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_usage_set_restatement
  BEFORE INSERT OR UPDATE OF inventory_item_id, occurred_on, qty_base, cogs_fils,
                             original_cogs_fils
  ON inventory_usage
  FOR EACH ROW EXECUTE FUNCTION public.set_usage_restatement();

-- ----------------------------------------------------------------------------
-- Recompute one row
-- ----------------------------------------------------------------------------
-- Used when the RESTATEMENTS changed rather than the row — which the trigger
-- above cannot see, because nothing about the usage row itself moved.
CREATE OR REPLACE FUNCTION public.recompute_usage_restatement(p_usage_id uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_item uuid;
  v_date date;
  v_qty  numeric;
  v_rid  uuid;
  v_rate numeric;
BEGIN
  SELECT inventory_item_id, occurred_on, qty_base
    INTO v_item, v_date, v_qty
    FROM inventory_usage WHERE id = p_usage_id FOR UPDATE;
  IF v_item IS NULL THEN
    RAISE EXCEPTION 'Usage row % not found', p_usage_id;
  END IF;

  SELECT restatement_id, rate_fils INTO v_rid, v_rate
    FROM public.covering_restatement(v_item, v_date);

  IF v_rid IS NULL THEN
    UPDATE inventory_usage
       SET restated_cogs_fils = NULL, restatement_id = NULL
     WHERE id = p_usage_id;
  ELSE
    UPDATE inventory_usage
       -- qty_base is signed, so a count overage restates to a negative figure
       -- exactly as it was costed negative in the first place.
       SET original_cogs_fils = coalesce(original_cogs_fils, cogs_fils),
           restated_cogs_fils = round(v_qty * v_rate),
           restatement_id     = v_rid
     WHERE id = p_usage_id;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.recompute_usage_restatement IS
  'Internal: re-derive one usage row''s restated cost after the set of applied '
  'restatements changed. Never from a stored snapshot.';

REVOKE EXECUTE ON FUNCTION public.recompute_usage_restatement(uuid) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- Apply
-- ----------------------------------------------------------------------------
-- One transaction: the restatement row, `original_cogs_fils` on every row in
-- scope, the audit rows, the recompute, and the item's forward costing method.
-- This is the "Cost restatement apply/reverse" row of the B0 table — a failure
-- part-way would leave some of a period re-costed and the rest not, which is
-- the one thing a correction must never do.
CREATE OR REPLACE FUNCTION public.apply_cost_restatement(
  p_item_id        uuid,
  p_from_method    text,
  p_to_method      text,
  p_old_rate_fils  numeric,
  p_new_rate_fils  numeric,
  p_period_from    date,
  p_period_to      date,
  p_note           text,
  p_set_item_fixed boolean,
  p_actor          uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_id         uuid;
  v_prev_m     text;
  v_prev_cost  numeric;
  v_row        record;
  v_n          int := 0;
BEGIN
  SELECT costing_method, default_cost_fils INTO v_prev_m, v_prev_cost
    FROM inventory_items WHERE id = p_item_id FOR UPDATE;
  IF v_prev_m IS NULL THEN
    RAISE EXCEPTION 'Inventory item not found';
  END IF;

  INSERT INTO cost_restatements (
    inventory_item_id, from_method, to_method, old_rate_fils, new_rate_fils,
    period_from, period_to, status, set_item_fixed, prev_method,
    prev_default_cost, note, created_by, applied_at
  ) VALUES (
    p_item_id, p_from_method, p_to_method, p_old_rate_fils, p_new_rate_fils,
    p_period_from, p_period_to, 'applied', coalesce(p_set_item_fixed, false),
    v_prev_m, v_prev_cost, p_note, p_actor, now()
  ) RETURNING id INTO v_id;

  FOR v_row IN
    SELECT id, qty_base, cogs_fils, original_cogs_fils, restated_cogs_fils
      FROM inventory_usage
     WHERE inventory_item_id = p_item_id
       AND occurred_on BETWEEN p_period_from AND p_period_to
     ORDER BY occurred_on, id
  LOOP
    -- Write-once. A second restatement over the same row must leave the
    -- original cost exactly as the first one found it.
    IF v_row.original_cogs_fils IS NULL THEN
      UPDATE inventory_usage SET original_cogs_fils = cogs_fils
       WHERE id = v_row.id;
    END IF;

    INSERT INTO restatement_rows
      (restatement_id, usage_id, cogs_before_fils, cogs_after_fils)
    VALUES (
      v_id, v_row.id,
      coalesce(v_row.restated_cogs_fils, v_row.cogs_fils),
      round(v_row.qty_base * p_new_rate_fils)
    );

    PERFORM public.recompute_usage_restatement(v_row.id);
    v_n := v_n + 1;
  END LOOP;

  IF v_n = 0 THEN
    RAISE EXCEPTION
      'Nothing was consumed for this item between % and %, so there is '
      'nothing to restate', p_period_from, p_period_to;
  END IF;

  -- Forward costing, so new consumption agrees with the corrected past.
  -- Optional: an owner restating one historical month may not want the item's
  -- live method changed at all.
  IF coalesce(p_set_item_fixed, false) THEN
    UPDATE inventory_items
       SET costing_method = 'fixed', default_cost_fils = p_new_rate_fils
     WHERE id = p_item_id;
  END IF;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION public.apply_cost_restatement IS
  'Re-cost one item''s consumption over one period at a fixed rate, in one '
  'transaction. Preserves each row''s original cost on first touch and records '
  'what it changed. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.apply_cost_restatement(
  uuid, text, text, numeric, numeric, date, date, text, boolean, uuid
) TO authenticated;

-- ----------------------------------------------------------------------------
-- Reverse
-- ----------------------------------------------------------------------------
-- Re-derives every row this restatement ever touched from its original cost and
-- the restatements that remain applied — so reversing the middle of three
-- overlapping corrections leaves the other two in force over their own rows,
-- and reversing all of them lands on the original cost to the fil.
CREATE OR REPLACE FUNCTION public.reverse_cost_restatement(
  p_id    uuid,
  p_actor uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_status   text;
  v_item     uuid;
  v_fixed    boolean;
  v_prev_m   text;
  v_prev_c   numeric;
  v_usage_id uuid;
BEGIN
  SELECT status, inventory_item_id, set_item_fixed, prev_method,
         prev_default_cost
    INTO v_status, v_item, v_fixed, v_prev_m, v_prev_c
    FROM cost_restatements WHERE id = p_id FOR UPDATE;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'Restatement not found';
  END IF;
  -- Under the lock, so two reversals of the same restatement cannot both pass.
  IF v_status <> 'applied' THEN
    RAISE EXCEPTION 'This restatement is not applied';
  END IF;

  UPDATE cost_restatements
     SET status = 'reversed', reversed_at = now()
   WHERE id = p_id;

  /*
   * Every row the restatement's own definition covers — NOT just the ones in
   * `restatement_rows`.
   *
   * Those are the rows the apply pass touched. A POS import uploaded after the
   * restatement was applied, with a report date inside the period, was restated
   * by the trigger and has no audit row; reversing from `restatement_rows`
   * alone would leave it carrying a restated cost from a restatement that is no
   * longer in force. The period is what the owner approved, so the period is
   * what gets re-derived.
   */
  FOR v_usage_id IN
    SELECT id FROM inventory_usage
     WHERE inventory_item_id = v_item
       AND occurred_on BETWEEN
             (SELECT period_from FROM cost_restatements WHERE id = p_id)
         AND (SELECT period_to   FROM cost_restatements WHERE id = p_id)
    UNION
    -- Defensive: anything still pointing at it from outside that window, which
    -- should be impossible and must not survive if it happens.
    SELECT id FROM inventory_usage WHERE restatement_id = p_id
  LOOP
    PERFORM public.recompute_usage_restatement(v_usage_id);
  END LOOP;

  -- Put the item's forward costing back only if this restatement changed it,
  -- and only if no LATER applied restatement has changed it since — otherwise
  -- reversing an old correction would silently undo a newer one.
  IF v_fixed AND NOT EXISTS (
    SELECT 1 FROM cost_restatements
     WHERE inventory_item_id = v_item AND status = 'applied'
       AND set_item_fixed
       AND seq > (SELECT seq FROM cost_restatements WHERE id = p_id)
  ) THEN
    UPDATE inventory_items
       SET costing_method = v_prev_m, default_cost_fils = v_prev_c
     WHERE id = v_item;
  END IF;

  -- p_actor is recorded on the restatement's own trail by the caller; kept in
  -- the signature so every money-moving entry point names its actor.
  PERFORM p_actor;
  RETURN p_id;
END;
$$;

COMMENT ON FUNCTION public.reverse_cost_restatement IS
  'Reverse one restatement, re-deriving every row it touched from the original '
  'cost and the restatements still applied. Safe out of order. Runs as the '
  'caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.reverse_cost_restatement(uuid, uuid)
  TO authenticated;


-- ===========================================================================
-- 12/23  20260807_settlement_dates.sql
-- ===========================================================================
\echo '  [12/23] 20260807_settlement_dates.sql'

-- ============================================================================
-- Rush OS — Every settlement row gets a date a report can filter on
--
-- Three dates matter to a platform payment and they are not the same date:
--
--   sales date      when the order was taken          settlements.sales_date
--   invoice period  what the fee covers               settlement_payments.period_*
--   payment date    when the money actually moved     settlement_payments.received_on
--
-- All three were nullable, and the nulls were not rare: every one of the 187
-- recorded payouts had no period, and manually entered settlements had no sales
-- date. A null cannot be compared to a range, so those rows silently dropped
-- out of every dated report — a fee that reduces no month's profit, a
-- receivable that belongs to no month's balance.
--
-- This migration gives every existing row a date, then makes the invariant the
-- validators already enforce a database rule, so the hole cannot reopen:
--
--   * every settlement has a sales date
--   * every commission entry has an invoice period, ordered
--   * every payout has a received-on date
--
-- Backfilled dates come from `created_at` — the day the row was recorded. That
-- is not the day the money moved, and for the arrears cases it can be weeks
-- out. It is recorded here as the honest best available: the alternative is a
-- row no report can see, which is what this fixes. Rows the owner can date
-- properly should be edited; nothing here guesses.
-- ============================================================================

-- ---------- settlements: a sales date on every row --------------------------

UPDATE settlements
   SET sales_date = created_at::date
 WHERE sales_date IS NULL;

ALTER TABLE settlements
  ALTER COLUMN sales_date SET NOT NULL;

COMMENT ON COLUMN settlements.sales_date IS
  'The business date these sales were taken on. The accrual date: this is the '
  'date a dated receivable or commission report filters on, NOT the date the '
  'money arrived (received_on).';

-- ---------- settlement_payments: a window on every row ----------------------

-- A commission entry describes an invoice period. Where one end was recorded,
-- trust it for both; where neither was, anchor to the day it was entered.
UPDATE settlement_payments
   SET period_from = COALESCE(period_from, period_to, created_at::date),
       period_to   = COALESCE(period_to, period_from, created_at::date)
 WHERE kind = 'commission'
   AND (period_from IS NULL OR period_to IS NULL);

-- A reversed range would make the day-count arithmetic negative.
UPDATE settlement_payments
   SET period_from = period_to,
       period_to   = period_from
 WHERE kind = 'commission'
   AND period_to < period_from;

-- A payout is a single day: the money arrived or it did not.
UPDATE settlement_payments
   SET received_on = created_at::date
 WHERE kind = 'payout'
   AND received_on IS NULL;

-- A payout carrying an invoice period is not an error — the owner may know
-- which weeks a lump sum covered — so periods are left alone on payouts.

ALTER TABLE settlement_payments
  ADD CONSTRAINT settlement_payments_dated CHECK (
    CASE kind
      WHEN 'commission' THEN
        period_from IS NOT NULL
        AND period_to IS NOT NULL
        AND period_to >= period_from
      WHEN 'payout' THEN
        received_on IS NOT NULL
      ELSE true
    END
  );

COMMENT ON CONSTRAINT settlement_payments_dated ON settlement_payments IS
  'Every row must be datable. A commission needs the invoice period it covers '
  '(so it can be apportioned across the months it spans); a payout needs the '
  'day the money arrived. Without one the row is invisible to dated reports.';

-- Range scans: commissions by overlapping period, payouts by payment date.
CREATE INDEX settlement_payments_period_idx
  ON settlement_payments (period_from, period_to)
  WHERE kind = 'commission';

CREATE INDEX settlement_payments_received_idx
  ON settlement_payments (received_on)
  WHERE kind = 'payout';


-- ===========================================================================
-- 13/23  20260808_delivery_rate_history.sql
-- ===========================================================================
\echo '  [13/23] 20260808_delivery_rate_history.sql'

-- ============================================================================
-- Rush OS — Delivery commission: what rate applied, and when
--
-- Three separate faults, all about a commission figure that could not be traced
-- back to a rate:
--
-- 1. THE RATE IS READ LIVE AND NEVER RECORDED. A day's commission is worked out
--    once, when its EOD is approved, from whatever `delivery_platforms` says at
--    that moment. Nothing stores which rate was used. Beanz is configured at
--    12.5%, yet 421,929 fils of its gross accrued at exactly 10.00% — the rate
--    change was made and never reached the figures, and there was no way to see
--    that from the data. Keeta and Beanz were also seeded at 0% with an active
--    flag, so their first sales booked no commission at all.
--
-- 2. ONE COLUMN HELD TWO DIFFERENT FACTS. `settlements.fee_fils` carried the
--    ACCRUED commission, and `confirmSettlementReceived` then OVERWROTE it with
--    the fee worked out at receipt. Because `expected_fils` is already net of
--    commission, that overwrite is normally 0 — so confirming a payout silently
--    erased a closed month's commission expense and raised its profit.
--
-- 3. A WRONG HISTORICAL RATE COULD NOT BE CORRECTED. Accruals are written once
--    and never revisited.
--
-- The fix, in three parts:
--
--   * `delivery_platform_rates` — effective-dated rates. The rate for a day is
--     the latest one starting on or before it. One rule, one function
--     (`platform_rate_on`), three callers.
--   * a rate SNAPSHOT on each accrual, so "which rate was this?" is answerable
--     from the row itself from now on.
--   * `accrued_fee_fils` and `received_fee_fils` as separate columns, and a
--     recompute action with a full before/after audit trail.
-- ============================================================================

-- ---------- 1. Accrual and receipt stop sharing a column --------------------

-- Renamed rather than left alongside a new column: two columns both meaning
-- "the fee" is the exact silent-divergence class this migration exists to end,
-- and the rename makes the compiler find every reader.
ALTER TABLE settlements
  RENAME COLUMN fee_fils TO accrued_fee_fils;

ALTER TABLE settlements
  ADD COLUMN received_fee_fils bigint
    CHECK (received_fee_fils IS NULL OR received_fee_fils >= 0);

COMMENT ON COLUMN settlements.accrued_fee_fils IS
  'The commission expected to be kept, from the rate in force on the sales '
  'date. This is the P&L figure. Written once at accrual and changed only by a '
  'recorded commission recompute — never by confirming a receipt.';

COMMENT ON COLUMN settlements.received_fee_fils IS
  'The commission actually kept, learned when the money arrived (expected '
  'less received). Reporting only: it is what the platform did, against what '
  'its published rate said it would do.';

-- ---------- 2. Effective-dated rates ----------------------------------------

CREATE TABLE delivery_platform_rates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id    uuid NOT NULL REFERENCES delivery_platforms (id) ON DELETE CASCADE,
  -- The first business date this rate applies to. It applies until the next
  -- row's effective_from, or forever.
  effective_from date NOT NULL,
  commission_bps integer NOT NULL
    CHECK (commission_bps >= 0 AND commission_bps <= 10000),
  fixed_fee_fils bigint NOT NULL CHECK (fixed_fee_fils >= 0),
  note           text,
  created_by     uuid REFERENCES auth.users (id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform_id, effective_from)
);

CREATE INDEX delivery_platform_rates_lookup_idx
  ON delivery_platform_rates (platform_id, effective_from DESC);

CREATE TRIGGER delivery_platform_rates_updated_at
  BEFORE UPDATE ON delivery_platform_rates
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE delivery_platform_rates ENABLE ROW LEVEL SECURITY;

CREATE POLICY dpr_owner_all ON delivery_platform_rates
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

-- Seed each platform's current rate, starting from the day the platform was
-- created. This is a STARTING POINT, not a claim about history: for Beanz the
-- figures show 10.00% was actually applied while the row says 12.5%, and only
-- the owner knows which was right and from when. The recompute preview puts the
-- two side by side so the difference is visible instead of assumed, and adding
-- a rate row with an earlier effective_from is how the owner corrects it.
INSERT INTO delivery_platform_rates
  (platform_id, effective_from, commission_bps, fixed_fee_fils, note)
SELECT id, created_at::date, commission_bps, fixed_fee_fils,
       'Opening rate, taken from the platform''s configured rate when rate '
       'history was introduced. Not verified against what was actually '
       'charged — see the commission recompute preview.'
  FROM delivery_platforms;

/**
 * The rate in force for a platform on a date: the latest one starting on or
 * before it.
 *
 * STABLE SECURITY DEFINER so the accrual path can read it under RLS without
 * every caller needing a policy on the rate table; it returns nothing but a
 * rate, which the owner configured.
 */
CREATE OR REPLACE FUNCTION public.platform_rate_on(
  p_platform_id uuid,
  p_date        date
)
RETURNS TABLE (commission_bps integer, fixed_fee_fils bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT r.commission_bps, r.fixed_fee_fils
    FROM delivery_platform_rates r
   WHERE r.platform_id = p_platform_id
     AND r.effective_from <= p_date
   ORDER BY r.effective_from DESC
   LIMIT 1;
$$;

COMMENT ON FUNCTION public.platform_rate_on IS
  'The commission rate in force for a delivery platform on a business date: '
  'the latest rate row starting on or before it. Returns no row when the date '
  'precedes every recorded rate, which the caller must treat as "unknown", not '
  'as zero.';

REVOKE EXECUTE ON FUNCTION public.platform_rate_on(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_rate_on(uuid, date) TO authenticated;

-- ---------- 3. The rate used is recorded on the accrual ---------------------

ALTER TABLE daily_closing_delivery_lines
  ADD COLUMN commission_bps integer
    CHECK (commission_bps IS NULL
           OR (commission_bps >= 0 AND commission_bps <= 10000)),
  ADD COLUMN fixed_fee_fils bigint
    CHECK (fixed_fee_fils IS NULL OR fixed_fee_fils >= 0),
  ADD COLUMN commission_fils bigint
    CHECK (commission_fils IS NULL OR commission_fils >= 0);

COMMENT ON COLUMN daily_closing_delivery_lines.commission_bps IS
  'The rate used when this day''s commission was accrued. NULL on rows accrued '
  'before rate snapshots existed: for those the rate is genuinely not known, '
  'and guessing it from today''s configured rate is the error that hid the '
  'Beanz discrepancy. Only `commission_fils` is known for them.';

-- What was accrued IS recoverable for history: the auto settlement for that
-- closing and platform holds it. Matching on platform NAME because that is
-- what the settlement row stores.
UPDATE daily_closing_delivery_lines l
   SET commission_fils = s.accrued_fee_fils
  FROM settlements s, delivery_platforms p
 WHERE l.platform_id = p.id
   AND s.source_closing_id = l.closing_id
   AND s.channel = 'delivery'
   AND s.platform = p.name
   AND s.accrued_fee_fils IS NOT NULL
   AND l.commission_fils IS NULL;

-- ---------- 4. Recompute, with a before/after record ------------------------

CREATE TABLE commission_recomputes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id  uuid REFERENCES delivery_platforms (id) ON DELETE SET NULL,
  -- Kept as text as well, so the record still reads if a platform is removed.
  platform     text NOT NULL,
  period_from  date NOT NULL,
  period_to    date NOT NULL,
  status       text NOT NULL DEFAULT 'applied'
                 CHECK (status IN ('applied', 'reversed')),
  day_count    integer NOT NULL DEFAULT 0,
  delta_fils   bigint NOT NULL DEFAULT 0,
  note         text,
  created_by   uuid REFERENCES auth.users (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  reversed_at  timestamptz,
  CHECK (period_to >= period_from)
);

CREATE INDEX commission_recomputes_platform_idx
  ON commission_recomputes (platform_id, created_at DESC);

ALTER TABLE commission_recomputes ENABLE ROW LEVEL SECURITY;

CREATE POLICY commission_recomputes_owner_all ON commission_recomputes
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

-- One row per settlement the recompute moved. This is what a reversal reads,
-- so it stores both sides of both figures rather than a delta.
CREATE TABLE commission_recompute_rows (
  recompute_id    uuid NOT NULL
                    REFERENCES commission_recomputes (id) ON DELETE CASCADE,
  settlement_id   uuid NOT NULL REFERENCES settlements (id) ON DELETE CASCADE,
  sales_date      date NOT NULL,
  accrued_before  bigint,
  accrued_after   bigint NOT NULL,
  expected_before bigint NOT NULL,
  expected_after  bigint NOT NULL,
  PRIMARY KEY (recompute_id, settlement_id)
);

ALTER TABLE commission_recompute_rows ENABLE ROW LEVEL SECURITY;

CREATE POLICY commission_recompute_rows_owner_all ON commission_recompute_rows
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

/**
 * Bring a platform's accrued commission into line with its rate history, over
 * a period, in one transaction.
 *
 * Only PENDING settlements are touched. A received settlement's money has
 * already moved and its receivable is closed; moving its expected amount
 * afterwards would make the ledger disagree with the bank. The caller's preview
 * lists those days separately rather than silently skipping them.
 *
 * Runs as the caller, so RLS applies: owner only.
 */
CREATE OR REPLACE FUNCTION public.recompute_platform_commission(
  p_platform_id uuid,
  p_period_from date,
  p_period_to   date,
  p_note        text,
  p_actor       uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id       uuid;
  v_platform text;
  v_row      record;
  v_rate     record;
  v_fee      bigint;
  v_expected bigint;
  v_days     integer := 0;
  v_delta    bigint := 0;
BEGIN
  IF p_period_to < p_period_from THEN
    RAISE EXCEPTION 'The end date must be on or after the start date.';
  END IF;

  SELECT name INTO v_platform FROM delivery_platforms WHERE id = p_platform_id;
  IF v_platform IS NULL THEN
    RAISE EXCEPTION 'Platform not found.';
  END IF;

  INSERT INTO commission_recomputes
    (platform_id, platform, period_from, period_to, note, created_by)
  VALUES (p_platform_id, v_platform, p_period_from, p_period_to, p_note,
          p_actor)
  RETURNING id INTO v_id;

  -- Locked in sales-date order so a concurrent confirmation cannot slip a
  -- settlement from pending to received between the read and the write.
  FOR v_row IN
    SELECT s.id, s.sales_date, s.gross_fils, s.accrued_fee_fils,
           s.expected_fils, s.source_closing_id, l.orders
      FROM settlements s
      JOIN daily_closing_delivery_lines l
        ON l.closing_id = s.source_closing_id
       AND l.platform_id = p_platform_id
     WHERE s.channel = 'delivery'
       AND s.platform = v_platform
       AND s.auto_created
       AND s.status = 'pending'
       AND s.sales_date BETWEEN p_period_from AND p_period_to
     ORDER BY s.sales_date, s.id
       FOR UPDATE OF s
  LOOP
    SELECT * INTO v_rate
      FROM public.platform_rate_on(p_platform_id, v_row.sales_date);

    -- No rate on record for that date. Charging zero would quietly wipe the
    -- commission; the whole recompute stops instead.
    IF NOT FOUND THEN
      RAISE EXCEPTION
        'No rate is on record for % on %. Add the rate that applied from that '
        'date before recomputing.', v_platform, v_row.sales_date;
    END IF;

    v_fee := round(
      (COALESCE(v_row.gross_fils, 0)::numeric * v_rate.commission_bps) / 10000
    )::bigint + COALESCE(v_row.orders, 0) * v_rate.fixed_fee_fils;
    v_expected := GREATEST(0, COALESCE(v_row.gross_fils, 0) - v_fee);

    -- Nothing to record when this day already agrees with its rate. IS NOT
    -- DISTINCT FROM, not `=`: a day whose accrual was never recorded at all
    -- differs from any figure, and must not be skipped as if it matched.
    CONTINUE WHEN v_fee IS NOT DISTINCT FROM v_row.accrued_fee_fils
                  AND v_expected = v_row.expected_fils;

    INSERT INTO commission_recompute_rows
      (recompute_id, settlement_id, sales_date, accrued_before, accrued_after,
       expected_before, expected_after)
    VALUES (v_id, v_row.id, v_row.sales_date, v_row.accrued_fee_fils, v_fee,
            v_row.expected_fils, v_expected);

    UPDATE settlements
       SET accrued_fee_fils = v_fee,
           expected_fils    = v_expected
     WHERE id = v_row.id;

    UPDATE daily_closing_delivery_lines
       SET commission_bps  = v_rate.commission_bps,
           fixed_fee_fils  = v_rate.fixed_fee_fils,
           commission_fils = v_fee
     WHERE closing_id = v_row.source_closing_id
       AND platform_id = p_platform_id;

    v_days := v_days + 1;
    v_delta := v_delta + (v_fee - COALESCE(v_row.accrued_fee_fils, 0));
  END LOOP;

  IF v_days = 0 THEN
    RAISE EXCEPTION
      'Nothing to change: every pending day for % in that period already '
      'matches its rate.', v_platform;
  END IF;

  UPDATE commission_recomputes
     SET day_count = v_days, delta_fils = v_delta
   WHERE id = v_id;

  RETURN v_id;
END;
$$;

COMMENT ON FUNCTION public.recompute_platform_commission IS
  'Re-accrue a delivery platform''s commission over a period from its rate '
  'history, in one transaction, keeping a before/after row per settlement. '
  'Pending settlements only. Runs as the caller, so RLS applies.';

REVOKE EXECUTE ON FUNCTION public.recompute_platform_commission(
  uuid, date, date, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.recompute_platform_commission(
  uuid, date, date, text, uuid) TO authenticated;

/**
 * Undo a recompute, restoring each settlement's figures from the stored
 * before-values.
 *
 * Restores from what was recorded rather than re-deriving: re-deriving would
 * need the rate history as it stood before the recompute, which is not kept.
 * A settlement confirmed received since the recompute is left alone and named,
 * for the same reason the recompute skips received days.
 */
CREATE OR REPLACE FUNCTION public.reverse_commission_recompute(
  p_id    uuid,
  p_actor uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_row    record;
  v_n      integer := 0;
  v_locked text;
BEGIN
  SELECT status INTO v_status FROM commission_recomputes
   WHERE id = p_id FOR UPDATE;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'Recompute not found.';
  END IF;
  IF v_status <> 'applied' THEN
    RAISE EXCEPTION 'That recompute has already been reversed.';
  END IF;

  SELECT string_agg(to_char(r.sales_date, 'YYYY-MM-DD'), ', ' ORDER BY r.sales_date)
    INTO v_locked
    FROM commission_recompute_rows r
    JOIN settlements s ON s.id = r.settlement_id
   WHERE r.recompute_id = p_id
     AND s.status <> 'pending';
  IF v_locked IS NOT NULL THEN
    RAISE EXCEPTION
      'These days have been reconciled since the recompute, so their figures '
      'cannot be put back: %. Undo the reconciliation first.', v_locked;
  END IF;

  FOR v_row IN
    SELECT r.settlement_id, r.accrued_before, r.expected_before
      FROM commission_recompute_rows r
     WHERE r.recompute_id = p_id
     ORDER BY r.sales_date, r.settlement_id
  LOOP
    UPDATE settlements
       SET accrued_fee_fils = v_row.accrued_before,
           expected_fils    = v_row.expected_before
     WHERE id = v_row.settlement_id;

    UPDATE daily_closing_delivery_lines l
       SET commission_fils = v_row.accrued_before
      FROM settlements s
     WHERE s.id = v_row.settlement_id
       AND l.closing_id = s.source_closing_id
       AND l.platform_id = (SELECT platform_id FROM commission_recomputes
                             WHERE id = p_id);

    v_n := v_n + 1;
  END LOOP;

  UPDATE commission_recomputes
     SET status = 'reversed', reversed_at = now()
   WHERE id = p_id;

  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION public.reverse_commission_recompute IS
  'Undo a commission recompute from its stored before-values, in one '
  'transaction. Refuses when any of its days has since been reconciled.';

REVOKE EXECUTE ON FUNCTION public.reverse_commission_recompute(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reverse_commission_recompute(uuid, uuid)
  TO authenticated;

-- ---------- 5. The two writers follow the rename ----------------------------
--
-- `post_closing_effects` and `update_daily_closing_with_effects` both write the
-- settlement and its delivery lines. Redefined here rather than edited in
-- 20260802 so the history of what changed when stays readable.
--
-- The settlement payload's key is renamed with the column, and the delivery
-- lines now carry the rate snapshot the accrual was computed from. The figure
-- itself is still worked out in `src/services/daily-closing.ts` — writing the
-- commission rule a second time in plpgsql would give the same question two
-- answers — and passed in.

CREATE OR REPLACE FUNCTION public.post_closing_effects(
  p_closing_id    uuid,
  p_report_date   date,
  p_cash_in_fils  bigint,
  p_settlements   jsonb,
  p_actor         uuid
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_expected int;
  v_posted   int;
BEGIN
  IF jsonb_typeof(p_settlements) <> 'array' THEN
    RAISE EXCEPTION 'p_settlements must be a JSON array';
  END IF;

  DELETE FROM cash_movements
   WHERE source_type = 'daily_closing' AND source_id = p_closing_id;

  -- Only the pending ones. A settlement already reconciled into the bank is
  -- real money received; the callers refuse to touch a day that has one.
  DELETE FROM settlements
   WHERE source_closing_id = p_closing_id AND status = 'pending';

  IF p_cash_in_fils > 0 THEN
    INSERT INTO cash_movements (
      direction, reason, amount_fils, method, occurred_on,
      affects_pl, account, source_type, source_id, created_by
    ) VALUES (
      'in', 'Cash sales — ' || p_report_date::text, p_cash_in_fils, 'Cash',
      p_report_date, false, 'register', 'daily_closing', p_closing_id, p_actor
    );
  END IF;

  INSERT INTO settlements (
    channel, platform, period_label, expected_fils, accrued_fee_fils,
    gross_fils, sales_date, source_closing_id, auto_created, created_by
  )
  SELECT s->>'channel',
         NULLIF(s->>'platform', ''),
         p_report_date::text,
         (s->>'expected_fils')::bigint,
         CASE WHEN s->>'accrued_fee_fils' IS NULL THEN NULL
              ELSE (s->>'accrued_fee_fils')::bigint END,
         CASE WHEN s->>'gross_fils' IS NULL THEN NULL
              ELSE (s->>'gross_fils')::bigint END,
         p_report_date,
         p_closing_id,
         true,
         p_actor
    FROM jsonb_array_elements(p_settlements) AS s;

  -- Record which rate produced each delivery accrual, from the SAME payload row
  -- that carried the accrual. Taking it from anywhere else — the platform's
  -- current rate, a second lookup — is how a figure and its stated rate come to
  -- disagree, which is the fault this migration exists to end.
  UPDATE daily_closing_delivery_lines l
     SET commission_bps  = (s->>'commission_bps')::int,
         fixed_fee_fils  = (s->>'fixed_fee_fils')::bigint,
         commission_fils = (s->>'accrued_fee_fils')::bigint
    FROM jsonb_array_elements(p_settlements) AS s
   WHERE s->>'channel' = 'delivery'
     AND s->>'platform_id' IS NOT NULL
     AND s->>'commission_bps' IS NOT NULL
     AND l.closing_id = p_closing_id
     AND l.platform_id = (s->>'platform_id')::uuid;

  -- Every row asked for must be there. If a policy silently filtered one, the
  -- day would read as approved while owing less than it does.
  v_expected := jsonb_array_length(p_settlements);
  SELECT count(*) INTO v_posted FROM settlements
   WHERE source_closing_id = p_closing_id AND status = 'pending';
  IF v_posted <> v_expected THEN
    RAISE EXCEPTION
      'expected % settlements for this closing, found %', v_expected, v_posted;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.post_closing_effects(
  uuid, date, bigint, jsonb, uuid
) FROM PUBLIC;

-- The delivery-line writer, now carrying the snapshot.
CREATE OR REPLACE FUNCTION public.write_closing_delivery_lines(
  p_closing_id     uuid,
  p_delivery_lines jsonb
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM daily_closing_delivery_lines WHERE closing_id = p_closing_id;
  INSERT INTO daily_closing_delivery_lines
    (closing_id, platform_id, sales_fils, orders,
     commission_bps, fixed_fee_fils, commission_fils)
  SELECT p_closing_id,
         (l->>'platform_id')::uuid,
         (l->>'sales_fils')::bigint,
         (l->>'orders')::int,
         CASE WHEN l->>'commission_bps' IS NULL THEN NULL
              ELSE (l->>'commission_bps')::int END,
         CASE WHEN l->>'fixed_fee_fils' IS NULL THEN NULL
              ELSE (l->>'fixed_fee_fils')::bigint END,
         CASE WHEN l->>'commission_fils' IS NULL THEN NULL
              ELSE (l->>'commission_fils')::bigint END
    FROM jsonb_array_elements(p_delivery_lines) AS l;
END;
$$;

COMMENT ON FUNCTION public.write_closing_delivery_lines IS
  'Internal: replace a closing''s delivery lines, including the commission rate '
  'each was accrued at. Callers must hold the closing row lock.';

REVOKE EXECUTE ON FUNCTION public.write_closing_delivery_lines(uuid, jsonb)
  FROM PUBLIC;

-- The edit path, pointed at that shared writer so the snapshot columns cannot
-- be forgotten on one of the two paths that write a delivery line.

CREATE OR REPLACE FUNCTION public.update_daily_closing_with_effects(
  p_closing_id     uuid,
  p_figures        jsonb,
  p_expected_fils  bigint,
  p_variance_fils  bigint,
  p_delivery_lines jsonb,
  p_repost         boolean,
  p_cash_in_fils   bigint,
  p_settlements    jsonb,
  p_actor          uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_date   date;
  v_status text;
BEGIN
  SELECT report_date, status INTO v_date, v_status
    FROM daily_closings WHERE id = p_closing_id FOR UPDATE;

  IF v_date IS NULL THEN
    RAISE EXCEPTION 'Closing not found';
  END IF;
  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'Cannot edit a rejected closing';
  END IF;

  -- Re-checked here, under the lock, even though the service checks it too: a
  -- reconciliation confirmed between the read and the write would otherwise
  -- have its bank credit left pointing at a settlement this call deletes.
  IF EXISTS (
    SELECT 1 FROM settlements
     WHERE source_closing_id = p_closing_id AND status <> 'pending'
  ) THEN
    RAISE EXCEPTION
      'This day''s money has already been reconciled. Undo the reconciliation '
      'before editing this closing.';
  END IF;

  UPDATE daily_closings
     SET total_orders          = (p_figures->>'total_orders')::int,
         discount_fils         = (p_figures->>'discount_fils')::bigint,
         cash_sales_fils       = (p_figures->>'cash_sales_fils')::bigint,
         cash_orders           = (p_figures->>'cash_orders')::int,
         card_sales_fils       = (p_figures->>'card_sales_fils')::bigint,
         card_orders           = (p_figures->>'card_orders')::int,
         benefitpay_sales_fils = (p_figures->>'benefitpay_sales_fils')::bigint,
         benefitpay_orders     = (p_figures->>'benefitpay_orders')::int,
         delivery_sales_fils   = (p_figures->>'delivery_sales_fils')::bigint,
         gross_sales_fils      = (p_figures->>'gross_sales_fils')::bigint,
         cash_counted_fils     = CASE
           WHEN p_figures->>'cash_counted_fils' IS NULL THEN NULL
           ELSE (p_figures->>'cash_counted_fils')::bigint END,
         cash_expected_fils    = p_expected_fils,
         cash_variance_fils    = p_variance_fils,
         notes                 = NULLIF(p_figures->>'notes', ''),
         updated_at            = now()
   WHERE id = p_closing_id;

  PERFORM public.write_closing_delivery_lines(p_closing_id, p_delivery_lines);

  IF p_repost THEN
    PERFORM public.post_closing_effects(
      p_closing_id, v_date, p_cash_in_fils, p_settlements, p_actor);
  END IF;

  RETURN p_closing_id;
END;
$$;

COMMENT ON FUNCTION public.update_daily_closing_with_effects IS
  'Edit a closing''s figures and delivery lines, and rebuild its money effects '
  'when it was already approved, in one transaction. Refuses a day whose money '
  'has been reconciled. Runs as the caller, so RLS applies.';



-- ===========================================================================
-- 14/23  20260809_platform_fee_kinds.sql
-- ===========================================================================
\echo '  [14/23] 20260809_platform_fee_kinds.sql'

-- ============================================================================
-- Rush OS — Typed platform fees, and the invoices they come on
--
-- The platform model could only describe ONE kind of deduction: a percentage
-- of each order plus a fixed fee per order. Real delivery platforms also
-- charge:
--
--   * a flat monthly subscription (the owner pays Talabat 25 BHD)
--   * payment processing on top of commission
--   * marketing, promoted-listing and ad fees
--   * merchant-funded discounts, where the shop funds the promotion
--
-- With nowhere to put them, those charges were recorded as delivery
-- "commission" entries. And `getProfitReport` excludes EVERY recorded delivery
-- commission entry — correctly, because the per-order commission is already
-- accrued at EOD and counting both would double it. The consequence is that
-- 236,392 fils of recorded Talabat and Beanz charges reduced profit by nothing
-- at all. Talabat retains up to 62.37% of gross; the P&L saw the configured
-- percentage.
--
-- So the exclusion stops being about the CHANNEL and becomes about the KIND:
--
--   a recorded fee reaches the P&L unless it is a per-order commission on a
--   delivery platform, where an accrual for the same money already exists.
--
-- One rule, in `src/lib/calculations/settlement-fees.ts`, with the same words.
-- ============================================================================

ALTER TABLE settlement_payments
  ADD COLUMN fee_kind text;

-- Map what the free-text labels said. The preset options were per channel:
-- card "Processing fee" / "Bank charge", delivery "Commission" / "Fixed fee",
-- BenefitPay "Fee". Anything else becomes 'other', which still reaches the
-- P&L — the safe direction, because the fault being fixed is a charge that
-- reduced nothing.
UPDATE settlement_payments
   SET fee_kind = CASE
     WHEN kind <> 'commission'                       THEN NULL
     WHEN fee_type ILIKE '%subscription%'            THEN 'subscription'
     WHEN fee_type ILIKE '%marketing%'
       OR fee_type ILIKE '%promot%'
       OR fee_type ILIKE '%advert%'
       OR fee_type ILIKE '%ads%'                     THEN 'marketing'
     WHEN fee_type ILIKE '%discount%'                THEN 'promo_funded'
     WHEN fee_type ILIKE '%processing%'
       OR fee_type ILIKE '%bank charge%'             THEN 'processing'
     WHEN fee_type ILIKE '%commission%'
       OR fee_type ILIKE '%fixed fee%'               THEN 'order_commission'
     -- The BenefitPay preset was the bare word "Fee", and card/BenefitPay have
     -- no accrual, so whatever it was it belongs in the P&L. 'processing' is
     -- the honest reading of a payment rail's fee.
     WHEN channel <> 'delivery'                      THEN 'processing'
     -- An unlabelled DELIVERY fee is the ambiguous case: it may be the
     -- per-order commission (already accrued) or one of the charges that was
     -- never visible. Left as 'order_commission', which keeps today's P&L
     -- figure exactly — this migration must not silently move a closed month.
     -- The owner re-types the ones that were really subscriptions.
     ELSE 'order_commission'
   END;

-- `fee_kind IS NOT NULL AND` is load-bearing, not belt-and-braces: without it
-- an untyped charge passes. `NULL IN (...)` evaluates to NULL, and Postgres
-- accepts a row whose CHECK is NULL — so the one case this constraint exists to
-- catch would have been the one case it let through. The backfill test caught
-- exactly that.
ALTER TABLE settlement_payments
  ADD CONSTRAINT settlement_payments_fee_kind CHECK (
    CASE kind
      WHEN 'commission' THEN fee_kind IS NOT NULL AND fee_kind IN (
        'order_commission', 'subscription', 'processing', 'marketing',
        'promo_funded', 'other')
      ELSE fee_kind IS NULL
    END
  );

COMMENT ON COLUMN settlement_payments.fee_kind IS
  'What kind of charge this is. Decides whether it reaches the P&L: every kind '
  'does, except order_commission on a delivery platform, where the per-order '
  'accrual from the EOD already carries the same money. NULL on payouts.';

COMMENT ON COLUMN settlement_payments.fee_type IS
  'The owner''s own words for the charge. Descriptive only — `fee_kind` is what '
  'reporting reads.';

CREATE INDEX settlement_payments_fee_kind_idx
  ON settlement_payments (fee_kind)
  WHERE kind = 'commission';

-- ---------- Platform invoices ------------------------------------------------
--
-- A platform's monthly statement: commission, subscription and whatever else,
-- for a period. Recording it gives the owner something to reconcile the fee
-- entries against — "Talabat billed 180.000, I have recorded 155.000, 25.000 is
-- missing" — which is the question that was unanswerable.

CREATE TABLE platform_invoices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id uuid REFERENCES delivery_platforms (id) ON DELETE SET NULL,
  -- Kept as text too, so an invoice still reads if a platform is removed, and
  -- so card / BenefitPay statements can use the same table.
  channel     text NOT NULL CHECK (channel IN ('card', 'delivery', 'benefitpay')),
  platform    text,
  period_from date NOT NULL,
  period_to   date NOT NULL,
  -- The platform's own invoice number. Advisory, like `reference` on a payment:
  -- the same statement can legitimately be re-issued.
  reference   text,
  total_fils  bigint NOT NULL CHECK (total_fils >= 0),
  note        text,
  created_by  uuid REFERENCES auth.users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (period_to >= period_from)
);

CREATE INDEX platform_invoices_period_idx
  ON platform_invoices (channel, platform, period_from, period_to);

CREATE TRIGGER platform_invoices_updated_at BEFORE UPDATE ON platform_invoices
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE platform_invoices ENABLE ROW LEVEL SECURITY;

CREATE POLICY platform_invoices_owner_all ON platform_invoices
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

-- A fee entry can say which invoice it came on. ON DELETE SET NULL, not
-- CASCADE: deleting a mistyped invoice must not delete the real charges that
-- were recorded against it.
ALTER TABLE settlement_payments
  ADD COLUMN invoice_id uuid REFERENCES platform_invoices (id) ON DELETE SET NULL;

CREATE INDEX settlement_payments_invoice_idx
  ON settlement_payments (invoice_id)
  WHERE invoice_id IS NOT NULL;

COMMENT ON COLUMN settlement_payments.invoice_id IS
  'The platform statement this charge came on, when the owner recorded one. An '
  'invoice''s pending / partial / settled state is DERIVED from the entries '
  'pointing at it, never stored: a stored status is a second copy of a sum, and '
  'a status column that disagrees with its own lines is worse than no column.';


-- ===========================================================================
-- 15/23  20260810_settlement_allocations.sql
-- ===========================================================================
\echo '  [15/23] 20260810_settlement_allocations.sql'

-- B4-1 — a payout retires the days it paid for.
--
-- THE PROBLEM
--
-- 560 of 561 settlements say `pending`. Over 4.9 million fils of the 5.56
-- million accrued has actually arrived; the rows do not know it.
--
-- The cause is two parallel mechanisms for the same event. Accruals were to be
-- retired one day at a time through `confirmSettlement` / `reconcileSettlements`
-- — but no screen has ever called either; both routes are reachable only by
-- hand-written HTTP. What the owner actually uses is the pooled ledger: a
-- `settlement_payments` payout row per bank credit, because platforms pay in
-- lump sums covering many days. Those rows never touched `settlements`.
--
-- So the channel totals were right (the ledger nets received and kept off the
-- pooled accrual) while every individual day was wrong. The owner could see
-- "Talabat owes 16.186" but not WHICH days were unpaid, which is the only form
-- of the figure you can act on: Jahez has owed 10.385 across nine days since
-- 2026-07-13 and nothing distinguishes those nine days from the paid ones.
-- `recompute_platform_commission`'s pending-only guard also protected nothing,
-- since every day qualified.
--
-- THE FIX
--
-- One mechanism. A receipt is a `settlement_payments` row — as it already is —
-- and it ALLOCATES itself against outstanding days, oldest first, splitting the
-- last day it reaches. The allocation rows are the receivable ledger: what is
-- outstanding on a day is `expected_fils` minus what has been allocated to it.
-- The per-day pooled figures stop being two claims that can disagree.
--
-- `reconcileSettlements` and `confirmSettlement` are deleted with their routes.
-- Keeping an unreachable second way to retire an accrual is how the two claims
-- came to disagree in the first place.
--
-- A note on `settlement_reconcile` cash movements, which the roadmap flagged as
-- untraceable for carrying no `source_id`: production holds **zero** of them.
-- The path that would create one was never used, and it is being removed, so
-- there is nothing to retrofit a source onto. Said plainly rather than fixed
-- invisibly.

-- ---------------------------------------------------------------------------
-- 1. `actual_fils` becomes `retired_fils`
-- ---------------------------------------------------------------------------
-- A rename, not a new column beside it. `actual_fils` meant "what arrived for
-- this day", written only by the confirm path that is going away; the new
-- figure is "how much of this day has been retired", which includes a fee the
-- provider kept out of what it owed. Those are different quantities and two
-- columns both meaning "received" is the drift this remediation keeps meeting
-- (`fee_fils` serving accrual and receipt; `spent_on` versus the movement
-- date). Renaming makes the compiler find every reader.

ALTER TABLE settlements DROP CONSTRAINT IF EXISTS settlements_actual_fils_check;
ALTER TABLE settlements RENAME COLUMN actual_fils TO retired_fils;
UPDATE settlements SET retired_fils = 0 WHERE retired_fils IS NULL;
ALTER TABLE settlements
  ALTER COLUMN retired_fils SET DEFAULT 0,
  ALTER COLUMN retired_fils SET NOT NULL,
  ADD CONSTRAINT settlements_retired_fils_check CHECK (retired_fils >= 0);

-- The status CHECK that enforces "status agrees with the sum it describes"
-- lives at the END of this file, after the backfill. It cannot be installed
-- here: between the rename and the backfill, `retired_fils` still holds the old
-- `actual_fils` value, which is a different quantity, and on real data one row
-- already disagrees. See section 7.

COMMENT ON COLUMN settlements.retired_fils IS
  'Sum of settlement_allocations for this day: cash received plus any fee the '
  'provider kept out of what it owed. Maintained only by '
  'allocate_settlement_payment / unallocate_settlement_payment.';

-- ---------------------------------------------------------------------------
-- 2. The allocation ledger
-- ---------------------------------------------------------------------------

CREATE TABLE settlement_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_payment_id uuid NOT NULL
    REFERENCES settlement_payments (id) ON DELETE CASCADE,
  settlement_id uuid NOT NULL REFERENCES settlements (id) ON DELETE CASCADE,
  amount_fils bigint NOT NULL CHECK (amount_fils > 0),
  created_by uuid REFERENCES auth.users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One receipt retires a given day once. A second tranche for the same day
  -- comes from a different receipt, which is what actually happens.
  UNIQUE (settlement_payment_id, settlement_id)
);

CREATE INDEX settlement_allocations_payment_idx
  ON settlement_allocations (settlement_payment_id);
CREATE INDEX settlement_allocations_settlement_idx
  ON settlement_allocations (settlement_id);

ALTER TABLE settlement_allocations ENABLE ROW LEVEL SECURITY;

CREATE POLICY settlement_allocations_owner_all ON settlement_allocations
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

COMMENT ON TABLE settlement_allocations IS
  'Which receipt retired which accrued day, and by how much. The receivable '
  'ledger: outstanding on a day = settlements.expected_fils - retired_fils.';

-- ---------------------------------------------------------------------------
-- 3. Which charges retire a receivable
-- ---------------------------------------------------------------------------
-- The same question B4-2 asked of the P&L, and deliberately the same answer:
-- is this charge ADDITIONAL to what the accrual already nets off?
--
--   * A delivery per-order commission is not. `expected_fils` for a delivery
--     day is already net of it, so allocating it would retire the day twice.
--   * A card or BenefitPay processing fee is. Those channels accrue GROSS, so
--     the processor's cut is part of what retires the day.
--   * A subscription, marketing fee or funded discount is, on any channel. The
--     platform kept it out of the money it owed.
--   * An untyped charge is treated as not additional. The receivable then looks
--     larger than it is, which is the safe direction: the owner chases it and
--     finds out. Guessing the other way is how Keeta and Beanz booked no
--     commission at all.
--
-- `src/lib/calculations/settlement-fees.ts` holds the identical rule for the
-- P&L. One fact, two uses, two implementations that a test pins together —
-- as with platform_rate_on / rateOn in B4-3.

CREATE OR REPLACE FUNCTION fee_is_additional_to_accrual(
  p_channel text,
  p_fee_kind text
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_fee_kind IS NOT NULL
     AND NOT (p_channel = 'delivery' AND p_fee_kind = 'order_commission');
$$;

-- ---------------------------------------------------------------------------
-- 4. Allocate a receipt
-- ---------------------------------------------------------------------------
-- Returns the amount it could NOT place. A non-zero remainder means money
-- arrived that no accrued day was waiting for: an accrual is missing, a payout
-- was entered twice, or the platform paid ahead. It is surfaced, never
-- swallowed — the clamp that hid exactly this is what B4-4 removed from the
-- cash-flow projection.
--
-- SECURITY INVOKER: RLS still applies, so a non-owner cannot retire anything.

CREATE OR REPLACE FUNCTION allocate_settlement_payment(
  p_payment_id uuid,
  p_settlement_ids uuid[] DEFAULT NULL,
  p_actor uuid DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_channel     text;
  v_platform    text;
  v_kind        text;
  v_fee_kind    text;
  v_amount      bigint;
  v_as_of       date;
  v_remaining   bigint;
  v_take        bigint;
  v_existing    integer;
  v_row         record;
BEGIN
  SELECT channel, platform, kind, fee_kind, amount_fils,
         COALESCE(received_on, period_to)
    INTO v_channel, v_platform, v_kind, v_fee_kind, v_amount, v_as_of
  FROM settlement_payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement entry % not found', p_payment_id;
  END IF;

  SELECT count(*) INTO v_existing
  FROM settlement_allocations WHERE settlement_payment_id = p_payment_id;
  IF v_existing > 0 THEN
    RAISE EXCEPTION 'This receipt has already been allocated; unallocate it first';
  END IF;

  -- A commission that the accrual already nets off retires nothing. Not an
  -- error: it is a real entry the owner wanted recorded, it just does not move
  -- the receivable.
  IF v_kind = 'commission'
     AND NOT fee_is_additional_to_accrual(v_channel, v_fee_kind) THEN
    RETURN 0;
  END IF;

  v_remaining := v_amount;

  -- Oldest day first. A receivable clears in the order it was incurred, and
  -- FIFO is the only rule that does not need to invent a correspondence
  -- between a lump sum and the days inside it. The platform is matched exactly,
  -- NULL included, so allocation follows the same (channel, platform) grouping
  -- the owner sees in the ledger.
  --
  -- Automatic matching never reaches past the receipt's own date: you cannot be
  -- paid for sales that have not happened, and letting a payout run forward
  -- would quietly absorb money that no accrued day was waiting for — which is
  -- the discrepancy the remainder exists to show. When the owner names the days
  -- explicitly, their choice is honoured and the cap does not apply.
  FOR v_row IN
    SELECT id, expected_fils, retired_fils
    FROM settlements
    WHERE channel = v_channel
      AND platform IS NOT DISTINCT FROM v_platform
      AND status = 'pending'
      AND retired_fils < expected_fils
      AND (p_settlement_ids IS NULL OR id = ANY (p_settlement_ids))
      AND (p_settlement_ids IS NOT NULL OR v_as_of IS NULL
           OR sales_date <= v_as_of)
    ORDER BY sales_date, id
    FOR UPDATE
  LOOP
    EXIT WHEN v_remaining <= 0;

    v_take := LEAST(v_row.expected_fils - v_row.retired_fils, v_remaining);

    INSERT INTO settlement_allocations
      (settlement_payment_id, settlement_id, amount_fils, created_by)
    VALUES (p_payment_id, v_row.id, v_take, p_actor);

    UPDATE settlements
    SET retired_fils = retired_fils + v_take,
        status = CASE
          WHEN retired_fils + v_take >= expected_fils THEN 'received'
          ELSE 'pending'
        END,
        -- Dated by the receipt that finished it off, not by today.
        received_on = CASE
          WHEN retired_fils + v_take >= expected_fils
            THEN COALESCE(v_as_of, settlements.received_on)
          ELSE settlements.received_on
        END
    WHERE id = v_row.id;

    v_remaining := v_remaining - v_take;
  END LOOP;

  RETURN v_remaining;
END $$;

REVOKE EXECUTE ON FUNCTION public.allocate_settlement_payment(uuid, uuid[], uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.allocate_settlement_payment(uuid, uuid[], uuid)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 5. Undo an allocation
-- ---------------------------------------------------------------------------
-- Deleting the payment would cascade the allocation rows away and leave
-- `retired_fils` overstating what arrived, with the status CHECK unable to see
-- it because nothing updated the row. So un-retiring is explicit.

CREATE OR REPLACE FUNCTION unallocate_settlement_payment(
  p_payment_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_row   record;
  v_count integer := 0;
BEGIN
  FOR v_row IN
    SELECT a.id, a.settlement_id, a.amount_fils
    FROM settlement_allocations a
    JOIN settlements s ON s.id = a.settlement_id
    WHERE a.settlement_payment_id = p_payment_id
    FOR UPDATE OF s, a
  LOOP
    UPDATE settlements
    SET retired_fils = retired_fils - v_row.amount_fils,
        -- Another receipt may also have covered this day, so it only drops back
        -- to pending once what is left no longer covers it.
        status = CASE
          WHEN retired_fils - v_row.amount_fils >= expected_fils THEN 'received'
          ELSE 'pending'
        END,
        received_on = CASE
          WHEN retired_fils - v_row.amount_fils >= expected_fils
            THEN settlements.received_on
          ELSE NULL
        END
    WHERE id = v_row.settlement_id;

    DELETE FROM settlement_allocations WHERE id = v_row.id;
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;

REVOKE EXECUTE ON FUNCTION public.unallocate_settlement_payment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.unallocate_settlement_payment(uuid)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. Deleting a receipt, atomically (B0)
-- ---------------------------------------------------------------------------
-- Three steps that must not split: un-retire the days, reverse the bank
-- cash-in, delete the entry. Half of this leaves either money in the bank that
-- no record explains, or days marked received with nothing behind them.

CREATE OR REPLACE FUNCTION delete_settlement_payment(
  p_payment_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_kind text;
BEGIN
  SELECT kind INTO v_kind
  FROM settlement_payments WHERE id = p_payment_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement entry % not found', p_payment_id;
  END IF;

  PERFORM unallocate_settlement_payment(p_payment_id);

  IF v_kind = 'payout' THEN
    DELETE FROM cash_movements
    WHERE source_type = 'settlement_payout' AND source_id = p_payment_id;
  END IF;

  DELETE FROM settlement_payments WHERE id = p_payment_id;
END $$;

REVOKE EXECUTE ON FUNCTION public.delete_settlement_payment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_settlement_payment(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. Deleting an accrued day
-- ---------------------------------------------------------------------------
-- `removeSettlement` deleted the row and left its bank cash-in behind. It now
-- refuses a day money has been allocated to — the receipt is the record to
-- correct, not the accrual — and reverses the legacy per-settlement movement
-- the retired confirm path used to post.

CREATE OR REPLACE FUNCTION delete_settlement(
  p_settlement_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_allocated bigint;
BEGIN
  PERFORM 1 FROM settlements WHERE id = p_settlement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement % not found', p_settlement_id;
  END IF;

  SELECT COALESCE(sum(amount_fils), 0) INTO v_allocated
  FROM settlement_allocations WHERE settlement_id = p_settlement_id;

  IF v_allocated > 0 THEN
    RAISE EXCEPTION
      'Money has been allocated to this day; delete the receipt instead';
  END IF;

  DELETE FROM cash_movements
  WHERE source_type = 'settlement' AND source_id = p_settlement_id;

  DELETE FROM settlements WHERE id = p_settlement_id;
END $$;

REVOKE EXECUTE ON FUNCTION public.delete_settlement(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_settlement(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 8. Backfill: retire the days the money already paid for
-- ---------------------------------------------------------------------------
-- Without this the feature does nothing for the five months of history that
-- motivated it: 4.9 million fils arrived against days that would all still
-- read `pending`.
--
-- Every receipt is replayed in the order it happened — a payout on the day it
-- arrived, a charge at the end of its invoice period — each allocated FIFO
-- against whatever was outstanding at that point. That is a reconstruction, not
-- a record: nobody wrote down which days a lump sum covered. It is the only
-- rule available that invents no amounts, moves no money, and leaves the
-- channel totals exactly as they were.
--
-- What it does NOT do: it posts no cash movement, changes no amount, and
-- touches no payment row. Only `settlements.retired_fils`, `status` and
-- `received_on` move, and only in the direction the receipts already imply.

-- Before replaying anything: put every day back to nothing-retired, so the
-- allocation ledger is the ONLY thing that says a receivable has been settled.
--
-- This is not tidying. `retired_fils` arrives here holding the old
-- `actual_fils`, written by the confirm-received path, and the receipts being
-- replayed below are `settlement_payments` rows written by the payout path. On
-- this shop's real data those two paths were both used for the same money:
--
--   settlements   2026-07-01 card  expected 42,700  actual_fils 39,997
--   payments      2026-07-01 card  payout           amount     39,997
--
-- Allocating the payment while the day already carried 39,997 would have
-- retired that receipt twice -- once where the confirm path put it, once
-- wherever FIFO placed the payout. The day would have looked settled and some
-- other day would have looked settled too, on one receipt.
--
-- It also cannot be allocated correctly without the reset: the allocator only
-- considers days that are `pending`, so a day left `received` is skipped and
-- its payment lands on a different day entirely.
--
-- What the reset does NOT do: it moves no money, deletes no payment, and
-- changes no amount. Every figure it clears is recomputed from the receipts
-- themselves in the loop below, and `expected_fils` -- what was accrued -- is
-- never touched. A day that really was settled is settled again by its own
-- receipt; a day that was not comes out pending, which is what it is.
--
-- `received_on` is cleared with it. It is set again by the receipt that
-- finishes a day off, and a `received_on` sitting on a day that is pending
-- again would be the same two-sources-of-truth problem in miniature.
UPDATE settlements
SET retired_fils = 0,
    status       = 'pending',
    received_on  = NULL
WHERE retired_fils <> 0 OR status <> 'pending' OR received_on IS NOT NULL;

DO $backfill$
DECLARE
  v_row       record;
  v_remainder bigint;
  v_placed    integer := 0;
  v_left      bigint := 0;
  v_reset     integer;
BEGIN
  FOR v_row IN
    SELECT id
    FROM settlement_payments
    WHERE kind = 'payout'
       OR fee_is_additional_to_accrual(channel, fee_kind)
    ORDER BY COALESCE(received_on, period_to, created_at::date), created_at, id
  LOOP
    v_remainder := allocate_settlement_payment(v_row.id, NULL, NULL);
    v_placed := v_placed + 1;
    v_left := v_left + v_remainder;
  END LOOP;

  SELECT count(*) INTO v_reset FROM settlements WHERE status = 'received';

  RAISE NOTICE 'settlement allocations: replayed % receipts, % fils unplaced, '
               '% days now fully retired',
    v_placed, v_left, v_reset;
END $backfill$;

-- ---------------------------------------------------------------------------
-- 9. The invariant, installed last
-- ---------------------------------------------------------------------------
-- The stored status must agree with the sum it describes.
--
-- B4-2 argued a status should be DERIVED rather than stored, and derived the
-- invoice one. This one stays stored: `settlements.status` is indexed, read by
-- the accrual recompute and the closing-edit guard, and a receivable is walked
-- far more often than it is written. The answer to "a stored status is a second
-- copy of a sum" is not to derive it here but to make the database refuse to
-- let the two disagree — which a CHECK can do and a derived column cannot
-- advertise. Written as two one-directional implications: a CASE whose result
-- can be NULL is accepted by Postgres, as `settlement_payments_fee_kind` found
-- out.
--
-- `expected_fils = 0` is carved out of the pending side. None exist today, but
-- a zero accrual owes nothing, so it can never satisfy `retired < expected`,
-- and a constraint that makes an INSERT impossible is a worse bug than the one
-- it prevents.
--
-- WHY IT IS DOWN HERE AND NOT UP THERE, where it reads more naturally: it was
-- up there, and it failed on this shop's real data at the first attempt. A
-- CHECK is validated against every existing row the moment it is added, and
-- between the rename in section 1 and the backfill above, `retired_fils` holds
-- a figure from the old confirm-received path that the new definition does not
-- fit. The constraint was right and its position was wrong. Adding it here
-- means it is checked against values this migration computed, and from then on
-- against every write.
ALTER TABLE settlements
  ADD CONSTRAINT settlements_status_matches_retired CHECK (
    (status <> 'received' OR retired_fils >= expected_fils)
    AND
    (status <> 'pending' OR retired_fils < expected_fils OR expected_fils = 0)
  );

-- And a one-off assertion that the reset plus replay left the two ledgers
-- agreeing to the fil. If `settlements.retired_fils` and the sum of
-- `settlement_allocations` ever part company, every receivable figure in the
-- application is wrong, and this is the one moment in the schema's life when
-- both sides are computed from scratch and can be compared cheaply.
DO $agree$
DECLARE
  v_bad integer;
  v_sum bigint;
  v_all bigint;
BEGIN
  SELECT count(*) INTO v_bad
  FROM settlements s
  WHERE s.retired_fils <> COALESCE(
    (SELECT sum(a.amount_fils) FROM settlement_allocations a
      WHERE a.settlement_id = s.id), 0);

  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'After the backfill, % settlement(s) disagree with their allocation '
      'rows. retired_fils must equal the sum of settlement_allocations for '
      'the day.', v_bad;
  END IF;

  SELECT COALESCE(sum(retired_fils), 0) INTO v_sum FROM settlements;
  SELECT COALESCE(sum(amount_fils), 0)  INTO v_all FROM settlement_allocations;
  RAISE NOTICE 'retired total % fils, allocation ledger % fils — agreed',
    v_sum, v_all;
END $agree$;


-- ===========================================================================
-- 16/23  20260811_opening_balances.sql
-- ===========================================================================
\echo '  [16/23] 20260811_opening_balances.sql'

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


-- ===========================================================================
-- 17/23  20260812_owner_capital.sql
-- ===========================================================================
\echo '  [17/23] 20260812_owner_capital.sql'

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


-- ===========================================================================
-- 18/23  20260813_bank_reconciliation.sql
-- ===========================================================================
\echo '  [18/23] 20260813_bank_reconciliation.sql'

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


-- ===========================================================================
-- 19/23  20260814_period_lock.sql
-- ===========================================================================
\echo '  [19/23] 20260814_period_lock.sql'

-- B5-2d — closing a period, so a closed month cannot silently move.
--
-- WHY THIS IS A DATABASE RULE AND NOT A CHECK IN THE SERVICES
--
-- A figure in a past month moves whenever anything dated into that month is
-- written, and this codebase has many such paths: an expense edit, a purchase
-- correction, a backdated cash movement, a count or waste entry with an
-- `effective_on` in a previous month, a cost restatement, a commission
-- recompute, a POS reprocess. The audit found one doing it for real —
-- `confirmSettlementReceived` overwrote the accrued fee and raised the profit
-- of a closed month (B4-3).
--
-- A guard in the service layer would have to be added to every one of those
-- paths and to every path written later, and the first one that forgot would
-- move a closed month quietly. That is the exact failure this whole remediation
-- is about: agreement between places that have to remember each other.
--
-- So the rule lives on the tables, as triggers. There is no path around it,
-- including a path nobody has written yet.
--
-- WHAT IS GUARDED
--
-- The ledgers that carry the figures, rather than every table that submits to
-- them. A waste approval, a count, a purchase payment and an EOD approval all
-- write `inventory_usage` or `cash_movements`, so guarding those two catches
-- their effects without a trigger on each submission table.
--
--   cash_movements                — every balance, and the "other P&L" line
--   expenses                      — the P&L period and the cash period
--   expense_lines                 — the category breakdown
--   inventory_usage               — COGS and losses
--   daily_closings                — revenue
--   daily_closing_delivery_lines  — accrued delivery commission
--   settlement_payments           — recorded fees
--
-- `daily_closing_delivery_lines` is not belt-and-braces: the commission
-- recompute (20260808) updates those lines and does not always touch the parent
-- closing, so without a guard of its own a recompute could change a locked
-- month's commission expense through the child table alone.
--
-- NOT guarded, and why: `pos_sales_rows` (its money reaches the P&L through
-- `inventory_usage`, which is guarded) and the submission tables above. The
-- figures cannot move without a guarded row moving with them.
--
-- WHAT IS DELIBERATELY STILL ALLOWED
--
-- A lock refuses writes that change a locked period's REPORTED FIGURES, not
-- every write that touches a row dated in one. So reconciling a closed month
-- still works — `cleared_on` appears in no report, and you reconcile a month
-- *after* closing it, not before. Allocating a receipt to an old accrued day
-- still works, because retiring a receivable changes a position and not a past
-- period's revenue. Notes and reasons can still be corrected.
--
-- Each trigger is told which columns matter, and only a change to one of those
-- is refused.

CREATE TABLE period_locks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Which record is the current one, and nothing else.
  --
  -- NOT `created_at`: `now()` returns the TRANSACTION's start time, so two lock
  -- changes made in one transaction carry the same timestamp and the newer one
  -- is indistinguishable from the older. The first test to close a period,
  -- re-open it and close it again inside one transaction found exactly that —
  -- the "latest" row came back as whichever UUID happened to sort higher. In
  -- production each change is its own transaction and it would have looked
  -- fine, which is the worst way for an ordering bug to behave.
  --
  -- A sequence is monotonic whatever the transaction boundaries are.
  seq bigint GENERATED ALWAYS AS IDENTITY,
  -- Everything on or before this date is closed.
  --
  -- One row per CHANGE, not one per period. The current lock is the most recent
  -- row, so re-opening a month is a new row with an earlier date rather than an
  -- edit or a delete — the history of what was closed when, and by whom, is
  -- kept whatever happens afterwards.
  --
  -- A single moving date rather than a set of closed periods, because books are
  -- closed in order. A per-period table would permit March closed, April open
  -- and May closed, which is not a state any accounting answer could be given
  -- for.
  --
  -- NULL means nothing is closed. Nullable rather than a sentinel date far in
  -- the past, so `current_lock_through` can answer "no lock" as NULL and the
  -- triggers take their early exit instead of comparing every row written in
  -- the shop's life against the year 1.
  locked_through date,
  note text,
  created_by uuid REFERENCES auth.users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX period_locks_seq_idx ON period_locks (seq DESC);

ALTER TABLE period_locks ENABLE ROW LEVEL SECURITY;

-- Closing the books is the owner's act.
CREATE POLICY period_locks_owner_write ON period_locks
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

-- But everyone may READ the lock date, and that is load-bearing rather than
-- generous. The triggers below run as whoever is writing: a worker submitting a
-- waste entry writes `inventory_usage`, and if the trigger could not see the
-- lock row it would find no lock and let the write through. The information is
-- a date, not money.
CREATE POLICY period_locks_read ON period_locks
  FOR SELECT USING (auth.role() = 'authenticated');

COMMENT ON TABLE period_locks IS
  'The books are closed through the most recent row''s locked_through date. '
  'One row per change, so re-opening keeps the history.';

-- ---------------------------------------------------------------------------
-- The current lock
-- ---------------------------------------------------------------------------
-- STABLE so a statement that writes many rows — a POS import, a restatement —
-- evaluates it once rather than per row.

CREATE OR REPLACE FUNCTION public.current_lock_through()
RETURNS date
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  SELECT locked_through FROM period_locks
   ORDER BY seq DESC
   LIMIT 1;
$$;

COMMENT ON FUNCTION public.current_lock_through IS
  'The date the books are closed through, or NULL if no period has been '
  'closed. Reads the highest-seq period_locks row.';

-- ---------------------------------------------------------------------------
-- Refuse a write that changes a locked period
-- ---------------------------------------------------------------------------
-- One function for every guarded table, configured per trigger:
--
--   TG_ARGV[0]  comma-separated date columns. The row belongs to the earliest
--               of them that is set — so a row with any date in a locked
--               period is a locked row. `expenses` has two (recognised_on for
--               the P&L, paid_on for the cash), and a fee entry has a window.
--   TG_ARGV[1..] the columns whose change is refused. Everything else — a note,
--               a reason, `cleared_on` — stays editable.

CREATE OR REPLACE FUNCTION public.refuse_write_in_locked_period()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_through  date := current_lock_through();
  v_old      jsonb;
  v_new      jsonb;
  v_old_date date;
  v_new_date date;
  v_col      text;
  i          integer;
BEGIN
  -- No period has ever been closed: nothing to protect.
  IF v_through IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW); END IF;

  v_old_date := earliest_date_in(v_old, TG_ARGV[0]);
  v_new_date := earliest_date_in(v_new, TG_ARGV[0]);

  -- `IS NOT NULL AND` is written out rather than left to three-valued logic.
  -- A NULL date means the row belongs to no period yet — an expense recorded
  -- and not paid has moved no money — so it must pass, and `v_new_date <=
  -- v_through` on a NULL would also pass, by evaluating to NULL and an IF
  -- treating that as false. Same outcome, but by accident. This remediation has
  -- already paid three times for a NULL that looked like a decision and was
  -- not, so the intent is on the page.
  IF TG_OP = 'INSERT' THEN
    IF v_new_date IS NOT NULL AND v_new_date <= v_through THEN
      RAISE EXCEPTION
        'The books are closed through %. This record (%) is dated % — re-open '
        'the period first if it really needs to change.',
        v_through, TG_TABLE_NAME, v_new_date
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_old_date IS NOT NULL AND v_old_date <= v_through THEN
      RAISE EXCEPTION
        'The books are closed through %. Deleting this record (%, dated %) '
        'would change a closed period — re-open it first.',
        v_through, TG_TABLE_NAME, v_old_date
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE. Either side counts: moving a row OUT of a locked period changes
  -- that period just as much as moving one in.
  IF (v_old_date IS NOT NULL AND v_old_date <= v_through)
     OR (v_new_date IS NOT NULL AND v_new_date <= v_through) THEN
    FOR i IN 1 .. TG_NARGS - 1 LOOP
      v_col := TG_ARGV[i];
      -- jsonb comparison, and IS DISTINCT FROM so a column going to or from
      -- NULL counts as a change. `<>` would read NULL and change nothing.
      IF (v_old -> v_col) IS DISTINCT FROM (v_new -> v_col) THEN
        RAISE EXCEPTION
          'The books are closed through %. Changing % in % would change a '
          'closed period — re-open it first.',
          v_through, v_col, TG_TABLE_NAME
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

-- The earliest date among the named columns of a row, or NULL if none is set.
CREATE OR REPLACE FUNCTION public.earliest_date_in(
  p_row jsonb,
  p_cols text
) RETURNS date
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_col  text;
  v_val  text;
  v_min  date;
  v_this date;
BEGIN
  IF p_row IS NULL THEN RETURN NULL; END IF;

  FOREACH v_col IN ARRAY string_to_array(p_cols, ',') LOOP
    v_val := p_row ->> trim(v_col);
    IF v_val IS NOT NULL THEN
      v_this := v_val::date;
      IF v_min IS NULL OR v_this < v_min THEN
        v_min := v_this;
      END IF;
    END IF;
  END LOOP;

  RETURN v_min;
END;
$$;

-- ---------------------------------------------------------------------------
-- A child row belongs to its parent's period
-- ---------------------------------------------------------------------------
-- `expense_lines` and `daily_closing_delivery_lines` carry no date of their
-- own; they are dated by the record they belong to.
--
--   TG_ARGV[0]  parent table
--   TG_ARGV[1]  the foreign-key column on this table
--   TG_ARGV[2]  the parent's date column
--   TG_ARGV[3..] the columns whose change is refused

CREATE OR REPLACE FUNCTION public.refuse_child_write_in_locked_period()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_through date := current_lock_through();
  v_old     jsonb;
  v_new     jsonb;
  v_date    date;
  v_parent  uuid;
  v_col     text;
  i         integer;
BEGIN
  IF v_through IS NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW); END IF;

  -- On an UPDATE that re-parents the row, the old parent's period is changed
  -- too; both are checked below by running the lookup for each distinct parent.
  FOREACH v_parent IN ARRAY ARRAY[
    (v_old ->> TG_ARGV[1])::uuid,
    (v_new ->> TG_ARGV[1])::uuid
  ] LOOP
    IF v_parent IS NULL THEN CONTINUE; END IF;

    EXECUTE format(
      'SELECT %I FROM %I WHERE id = $1', TG_ARGV[2], TG_ARGV[0]
    ) INTO v_date USING v_parent;

    IF v_date IS NULL OR v_date > v_through THEN CONTINUE; END IF;

    IF TG_OP <> 'UPDATE' THEN
      RAISE EXCEPTION
        'The books are closed through %. This row of % belongs to a record '
        'dated % — re-open the period first.',
        v_through, TG_TABLE_NAME, v_date
        USING ERRCODE = 'check_violation';
    END IF;

    FOR i IN 3 .. TG_NARGS - 1 LOOP
      v_col := TG_ARGV[i];
      IF (v_old -> v_col) IS DISTINCT FROM (v_new -> v_col) THEN
        RAISE EXCEPTION
          'The books are closed through %. Changing % in % would change a '
          'closed period (the record it belongs to is dated %) — re-open it '
          'first.',
          v_through, v_col, TG_TABLE_NAME, v_date
          USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;
  END LOOP;

  RETURN COALESCE(NEW, OLD);
END;
$$;

-- ---------------------------------------------------------------------------
-- The triggers
-- ---------------------------------------------------------------------------
-- `cleared_on` is absent from cash_movements' guarded list on purpose: it
-- appears in no report, and a month is reconciled after it is closed.

CREATE TRIGGER cash_movements_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON cash_movements
  FOR EACH ROW EXECUTE FUNCTION refuse_write_in_locked_period(
    'occurred_on',
    'direction', 'amount_fils', 'occurred_on', 'account', 'affects_pl');

CREATE TRIGGER expenses_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON expenses
  FOR EACH ROW EXECUTE FUNCTION refuse_write_in_locked_period(
    'recognised_on,paid_on',
    'recognised_on', 'paid_on', 'total_fils', 'method', 'account');

CREATE TRIGGER inventory_usage_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON inventory_usage
  FOR EACH ROW EXECUTE FUNCTION refuse_write_in_locked_period(
    'occurred_on',
    'occurred_on', 'qty_base', 'cogs_fils', 'restated_cogs_fils',
    'usage_class', 'inventory_item_id', 'source_type');

CREATE TRIGGER daily_closings_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON daily_closings
  FOR EACH ROW EXECUTE FUNCTION refuse_write_in_locked_period(
    'report_date',
    'report_date', 'status', 'gross_sales_fils', 'cash_sales_fils',
    'card_sales_fils', 'benefitpay_sales_fils', 'delivery_sales_fils',
    'discount_fils', 'total_orders');

CREATE TRIGGER settlement_payments_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON settlement_payments
  FOR EACH ROW EXECUTE FUNCTION refuse_write_in_locked_period(
    'period_from,received_on',
    'amount_fils', 'channel', 'platform', 'kind', 'fee_kind',
    'period_from', 'period_to', 'received_on');

CREATE TRIGGER expense_lines_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON expense_lines
  FOR EACH ROW EXECUTE FUNCTION refuse_child_write_in_locked_period(
    'expenses', 'expense_id', 'recognised_on',
    'category', 'amount_fils');

CREATE TRIGGER delivery_lines_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON daily_closing_delivery_lines
  FOR EACH ROW EXECUTE FUNCTION refuse_child_write_in_locked_period(
    'daily_closings', 'closing_id', 'report_date',
    'sales_fils', 'orders', 'commission_bps', 'fixed_fee_fils',
    'commission_fils');

-- ---------------------------------------------------------------------------
-- Close or re-open
-- ---------------------------------------------------------------------------
-- Both are the same act — recording what the books are now closed through — so
-- both are one insert. Re-opening is not a deletion: the record that March was
-- closed on the 3rd of April survives its re-opening on the 10th.
--
-- NOTE FOR FUTURE MIGRATIONS: these triggers fire for every writer, including a
-- migration backfilling historical rows. A migration that must touch closed
-- history has to lift the lock, do the work and restore it.

CREATE OR REPLACE FUNCTION public.set_period_lock(
  p_locked_through date,
  p_note           text,
  p_actor          uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_locked_through IS NULL THEN
    RAISE EXCEPTION 'A lock date is required. To re-open everything, '
                    'use clear_period_lock';
  END IF;

  INSERT INTO period_locks (locked_through, note, created_by)
  VALUES (p_locked_through, p_note, p_actor)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.set_period_lock(date, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_period_lock(date, text, uuid) TO authenticated;

-- Re-open everything, as a recorded act rather than by deleting the rows that
-- say what was closed.
CREATE OR REPLACE FUNCTION public.clear_period_lock(
  p_note  text,
  p_actor uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO period_locks (locked_through, note, created_by)
  VALUES (NULL, p_note, p_actor)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.clear_period_lock(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.clear_period_lock(text, uuid) TO authenticated;

COMMENT ON FUNCTION public.set_period_lock IS
  'Record what the books are closed through. Closing and re-opening are the '
  'same act; the history of both is kept.';


-- ===========================================================================
-- 20/23  20260815_net_sales_rename.sql
-- ===========================================================================
\echo '  [20/23] 20260815_net_sales_rename.sql'

-- B5-3: `gross_sales_fils` is not gross sales. Rename it to `net_sales_fils`.
--
-- `computeClosingFigures` (src/services/daily-closing.ts) builds the figure by
-- adding the four TENDERED amounts: cash + card + BenefitPay + delivery. That
-- is the money the shop was actually paid, after any discount given at the
-- till — the definition of NET sales. The discount the worker records sits in
-- its own column and was never inside this total.
--
-- Labelled "Gross sales" on the Profit page, it invited two wrong readings:
-- that the discount still had to come out of it (it is already out), and that
-- gross profit was being computed from a gross-of-discount base (it is not).
-- Over the audited period the mislabelled amount of discount was 681.291 BHD,
-- so the question is not academic.
--
-- This migration only renames. No figure changes, no row is touched, and the
-- CHECK expression follows the column automatically because Postgres stores it
-- as a parsed tree, not as text. The constraint's NAME is text, so it is
-- renamed here too — otherwise the next person to read an error message is
-- told about a column that no longer exists.

ALTER TABLE daily_closings
  RENAME COLUMN gross_sales_fils TO net_sales_fils;

ALTER TABLE daily_closings
  RENAME CONSTRAINT daily_closings_gross_sales_fils_check
  TO daily_closings_net_sales_fils_check;

-- plpgsql bodies are stored as TEXT and parsed when they run, so a column
-- rename does NOT reach inside them: `update_daily_closing_with_effects` would
-- keep assigning to `gross_sales_fils` and fail at the next closing edit. It is
-- recreated below, unchanged apart from the name (and the matching JSONB key,
-- which the TypeScript caller now sends as `net_sales_fils`).
--
-- `approve_daily_closing`, `post_closing_effects` and
-- `write_closing_delivery_lines` never touch this column, so they are left
-- alone. CREATE OR REPLACE keeps the function's existing privileges.

CREATE OR REPLACE FUNCTION public.update_daily_closing_with_effects(
  p_closing_id     uuid,
  p_figures        jsonb,
  p_expected_fils  bigint,
  p_variance_fils  bigint,
  p_delivery_lines jsonb,
  p_repost         boolean,
  p_cash_in_fils   bigint,
  p_settlements    jsonb,
  p_actor          uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_date   date;
  v_status text;
BEGIN
  SELECT report_date, status INTO v_date, v_status
    FROM daily_closings WHERE id = p_closing_id FOR UPDATE;

  IF v_date IS NULL THEN
    RAISE EXCEPTION 'Closing not found';
  END IF;
  IF v_status = 'voided' THEN
    RAISE EXCEPTION 'Cannot edit a rejected closing';
  END IF;

  -- Re-checked here, under the lock, even though the service checks it too: a
  -- reconciliation confirmed between the read and the write would otherwise
  -- have its bank credit left pointing at a settlement this call deletes.
  IF EXISTS (
    SELECT 1 FROM settlements
     WHERE source_closing_id = p_closing_id AND status <> 'pending'
  ) THEN
    RAISE EXCEPTION
      'This day''s money has already been reconciled. Undo the reconciliation '
      'before editing this closing.';
  END IF;

  UPDATE daily_closings
     SET total_orders          = (p_figures->>'total_orders')::int,
         discount_fils         = (p_figures->>'discount_fils')::bigint,
         cash_sales_fils       = (p_figures->>'cash_sales_fils')::bigint,
         cash_orders           = (p_figures->>'cash_orders')::int,
         card_sales_fils       = (p_figures->>'card_sales_fils')::bigint,
         card_orders           = (p_figures->>'card_orders')::int,
         benefitpay_sales_fils = (p_figures->>'benefitpay_sales_fils')::bigint,
         benefitpay_orders     = (p_figures->>'benefitpay_orders')::int,
         delivery_sales_fils   = (p_figures->>'delivery_sales_fils')::bigint,
         net_sales_fils        = (p_figures->>'net_sales_fils')::bigint,
         cash_counted_fils     = CASE
           WHEN p_figures->>'cash_counted_fils' IS NULL THEN NULL
           ELSE (p_figures->>'cash_counted_fils')::bigint END,
         cash_expected_fils    = p_expected_fils,
         cash_variance_fils    = p_variance_fils,
         notes                 = NULLIF(p_figures->>'notes', ''),
         updated_at            = now()
   WHERE id = p_closing_id;

  PERFORM public.write_closing_delivery_lines(p_closing_id, p_delivery_lines);

  IF p_repost THEN
    PERFORM public.post_closing_effects(
      p_closing_id, v_date, p_cash_in_fils, p_settlements, p_actor);
  END IF;

  RETURN p_closing_id;
END;
$$;

COMMENT ON FUNCTION public.update_daily_closing_with_effects IS
  'Edit a closing''s figures and delivery lines, and rebuild its money effects '
  'when it was already approved, in one transaction. Refuses a day whose money '
  'has been reconciled. Runs as the caller, so RLS applies.';

-- The period-lock trigger names its guarded columns as TG_ARGV strings, which
-- a rename cannot reach either: `earliest_date_in` would look up a key that is
-- no longer in the row's JSONB and read it as "not dated", letting an edit to
-- a closed day's net sales through. Recreated with the new name.
DROP TRIGGER IF EXISTS daily_closings_period_lock ON daily_closings;

CREATE TRIGGER daily_closings_period_lock
  BEFORE INSERT OR UPDATE OR DELETE ON daily_closings
  FOR EACH ROW EXECUTE FUNCTION refuse_write_in_locked_period(
    'report_date',
    'report_date', 'status', 'net_sales_fils', 'cash_sales_fils',
    'card_sales_fils', 'benefitpay_sales_fils', 'delivery_sales_fils',
    'discount_fils', 'total_orders');

COMMENT ON COLUMN daily_closings.net_sales_fils IS
  'Sum of the tendered amounts (cash + card + BenefitPay + delivery). Net of '
  'any discount given at the till; the discount itself is in discount_fils and '
  'is NOT deducted again.';


-- ===========================================================================
-- 21/23  20260816_allocation_backfill.sql
-- ===========================================================================
\echo '  [21/23] 20260816_allocation_backfill.sql'

-- ============================================================================
-- Rush OS — A previewable, re-runnable allocation pass
--
-- `20260810` made a receipt retire the days it paid for, and it ALSO ends with
-- a `DO $backfill$` block that replays every existing payout and every fee
-- additional to the accrual through `allocate_settlement_payment`, oldest
-- first. So the 177 historical payouts in this database are allocated by that
-- migration, inside its own transaction, the moment it is applied.
--
-- I claimed in the pre-deployment review that no backfill existed and that
-- receivables would stay wrong until a separate pass was approved. That was
-- wrong: I had read the function definitions and not the end of the file.
--
-- What `20260810` does not give, and this migration does:
--
--   * a PREVIEW. Its backfill runs unconditionally as part of the schema push,
--     reports a single NOTICE, and offers nothing to inspect beforehand. The
--     owner asked to see what the allocation would do before it did it, and on
--     a reconstruction — nobody recorded which days a lump sum covered — that
--     is a reasonable thing to insist on.
--   * a MONEY GUARD. Allocation must never credit the bank a second time, and
--     the review treated that as the main risk of the whole operation. Here it
--     is asserted rather than reasoned about.
--   * RE-RUNNABILITY. `allocate_settlement_payment` raises on a payment that
--     is already allocated, so `20260810`'s block cannot be run again. Any
--     payout recorded between now and the deploy — on the old code, which does
--     not allocate — would stay unallocated with no way to place it.
--   * an inspectable per-payment PLAN, so an unplaced remainder is a row the
--     owner can look at rather than a number in a log line.
--
-- It is therefore both the verification tool for what `20260810` is about to
-- do, and the means of finishing the job afterwards.
--
-- ---------------------------------------------------------------------------
-- The property that makes this safe to run
-- ---------------------------------------------------------------------------
-- An allocation moves no money. `allocate_settlement_payment` writes
-- `settlement_allocations` and `settlements.retired_fils`, and contains no
-- reference to `cash_movements` anywhere in its body. The bank cash-in was
-- posted when the payout was first recorded, by `recordPayout`, and in the live
-- database all 177 payouts already have exactly one movement each, totalling
-- the same 4,666,062 fils as the payouts themselves.
--
-- So a backfill cannot double-credit the bank. That is structural rather than
-- hopeful, but it is also the single worst thing that could go wrong, so the
-- runner ASSERTS it: it counts and sums `cash_movements` before and after and
-- aborts the whole pass if either moved by a fil. The test proves that
-- assertion fires, by making a movement appear mid-pass.
--
-- ---------------------------------------------------------------------------
-- Preview is the apply, rolled back
-- ---------------------------------------------------------------------------
-- A preview computed by a second implementation of FIFO is a preview that can
-- disagree with what it is previewing. This one runs the REAL allocation inside
-- a subtransaction and then raises a private error to roll it back, catching it
-- so the collected report survives — a plpgsql local variable is not undone by
-- a subtransaction rollback, only database state is.
--
-- The result: preview and apply execute the same loop over the same function
-- and cannot drift. The only difference between them is one boolean.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. What one payment's allocation did
-- ---------------------------------------------------------------------------

CREATE TYPE settlement_allocation_plan AS (
  payment_id      uuid,
  channel         text,
  platform        text,
  kind            text,
  fee_kind        text,
  as_of           date,
  amount_fils     bigint,
  allocated_fils  bigint,
  -- Money this payment could not place against any outstanding day. Nearly
  -- always zero. When it is not, an accrual is missing, the payment is a
  -- duplicate, or the platform paid ahead — and it is reported, never absorbed.
  unplaced_fils   bigint,
  days_retired    integer,
  -- True for a delivery per-order commission: the accrual is already net of it,
  -- so it retires nothing BY DESIGN and is not a failure to allocate.
  already_netted  boolean
);

COMMENT ON TYPE settlement_allocation_plan IS
  'One row per settlement payment considered by the allocation backfill: what '
  'it placed, what it could not place, and how many accrued days it retired.';

-- ---------------------------------------------------------------------------
-- 2. The runner — one body, two modes
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER, so RLS applies: only an owner can retire anything, and the
-- `settlement_allocations` policy is what stops a worker running this at all.

CREATE OR REPLACE FUNCTION run_settlement_allocation_backfill(
  p_commit   boolean,
  p_actor    uuid DEFAULT NULL,
  -- Optional scope, so the owner can take one channel at a time, look at what
  -- it did, and only then do the next. NULL means every channel / every
  -- platform; a platform name narrows to it exactly.
  p_channel  text DEFAULT NULL,
  p_platform text DEFAULT NULL
) RETURNS SETOF settlement_allocation_plan
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_plan     settlement_allocation_plan[] := '{}';
  v_item     settlement_allocation_plan;
  v_row      record;
  v_allocated bigint;
  v_days      integer;
  v_mv_n_before   bigint;
  v_mv_sum_before bigint;
  v_mv_n_after    bigint;
  v_mv_sum_after  bigint;
BEGIN
  SELECT count(*), COALESCE(sum(amount_fils), 0)
    INTO v_mv_n_before, v_mv_sum_before
  FROM cash_movements;

  BEGIN
    -- Oldest first, grouped the way the ledger groups: a receivable clears in
    -- the order it was incurred. Within a channel and platform the payment's
    -- own date orders it; `id` breaks a same-day tie so a re-run of the preview
    -- produces byte-identical output.
    FOR v_row IN
      SELECT sp.id,
             sp.channel,
             sp.platform,
             sp.kind,
             sp.fee_kind,
             COALESCE(sp.received_on, sp.period_to, sp.created_at::date) AS as_of,
             sp.amount_fils,
             (sp.kind = 'commission'
              AND NOT fee_is_additional_to_accrual(sp.channel, sp.fee_kind))
               AS already_netted
      FROM settlement_payments sp
      WHERE NOT EXISTS (
        SELECT 1 FROM settlement_allocations a
        WHERE a.settlement_payment_id = sp.id
      )
        AND (p_channel  IS NULL OR sp.channel  = p_channel)
        AND (p_platform IS NULL OR sp.platform = p_platform)
      ORDER BY sp.channel,
               sp.platform NULLS FIRST,
               COALESCE(sp.received_on, sp.period_to, sp.created_at::date),
               sp.id
    LOOP
      PERFORM allocate_settlement_payment(v_row.id, NULL, p_actor);

      -- What it placed is read back out of the allocation ledger, NOT inferred
      -- from the function's return value. `allocate_settlement_payment` returns
      -- the UNPLACED remainder, and for a charge the accrual already nets off it
      -- returns 0 while placing nothing at all — so `amount - returned` would
      -- have reported the whole charge as allocated. The first run of the
      -- idempotency case caught exactly that: a second pass appeared to place
      -- 4,000 more fils while `retired_fils` had not moved a fil.
      SELECT count(*), COALESCE(sum(amount_fils), 0)
        INTO v_days, v_allocated
      FROM settlement_allocations
      WHERE settlement_payment_id = v_row.id;

      v_item := ROW(
        v_row.id, v_row.channel, v_row.platform, v_row.kind, v_row.fee_kind,
        v_row.as_of, v_row.amount_fils,
        v_allocated,
        -- A netted charge is not "unplaced": it was never money owed to the
        -- shop, so reporting it as money that fitted nowhere would read as a
        -- discrepancy to chase.
        CASE WHEN v_row.already_netted THEN 0
             ELSE v_row.amount_fils - v_allocated END,
        v_days,
        v_row.already_netted
      )::settlement_allocation_plan;

      v_plan := v_plan || v_item;
    END LOOP;

    -- The guard. Allocation must not have moved a single fil of money.
    SELECT count(*), COALESCE(sum(amount_fils), 0)
      INTO v_mv_n_after, v_mv_sum_after
    FROM cash_movements;

    IF v_mv_n_after <> v_mv_n_before OR v_mv_sum_after <> v_mv_sum_before THEN
      RAISE EXCEPTION
        'Allocation backfill changed the cash ledger: % rows / % fils before, '
        '% rows / % fils after. Allocation retires a receivable; it never '
        'moves money. Nothing has been committed.',
        v_mv_n_before, v_mv_sum_before, v_mv_n_after, v_mv_sum_after;
    END IF;

    IF NOT p_commit THEN
      -- Private signal. Rolls back everything this block wrote; `v_plan` is a
      -- local variable and survives, which is what makes the preview exact.
      RAISE EXCEPTION 'allocation backfill preview' USING ERRCODE = 'RB001';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'RB001' THEN
      NULL;
  END;

  RETURN QUERY SELECT * FROM unnest(v_plan);
END $$;

COMMENT ON FUNCTION run_settlement_allocation_backfill(boolean, uuid, text, text) IS
  'Allocate every settlement payment that has no allocation rows yet, oldest '
  'first, optionally scoped to one channel or platform. p_commit false previews '
  'by running the real allocation and rolling it back, so preview and apply '
  'cannot drift. Aborts if the cash ledger changes. Idempotent: a payment that '
  'already has allocations is skipped, so a second run places nothing.';

REVOKE EXECUTE ON FUNCTION public.run_settlement_allocation_backfill(boolean, uuid, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_settlement_allocation_backfill(boolean, uuid, text, text)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. What is actually still owed
-- ---------------------------------------------------------------------------
-- The headline "still owed" has been accrued − received, which OVERSTATES the
-- receivable by every fee the provider kept: card and BenefitPay accrue GROSS,
-- so a processing fee is part of what retires the day, not money still coming.
-- Delivery accrues NET, so its per-order commission is already inside
-- `expected_fils` and retires nothing — counting it again would understate.
--
-- `fee_is_additional_to_accrual` is the same rule the P&L uses, which is why
-- this summary and the profit report cannot disagree about a fee.

CREATE OR REPLACE FUNCTION settlement_receivable_summary()
RETURNS TABLE (
  channel          text,
  accrued_fils     bigint,
  retired_fils     bigint,
  outstanding_fils bigint,
  unplaced_payments_fils bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  -- Two different facts, kept in two columns on purpose.
  --
  -- `outstanding` is what the platforms still owe: accrued minus retired, and
  -- nothing else. An earlier version subtracted the payments that had not been
  -- allocated yet, on the reasoning that the money had arrived even if it was
  -- unmatched. That reads correctly only while the whole ledger is unallocated;
  -- once a pass has run, a payment that could not be placed got subtracted from
  -- a receivable it had nothing to do with, and the staging rehearsal showed
  -- card reporting 120,891 outstanding when 175,205 was genuinely unretired.
  --
  -- `unplaced_payments` is the opposite problem and belongs beside it, not
  -- inside it: money that arrived which no accrued day was waiting for. It is
  -- a discrepancy to investigate — a missing accrual, a duplicated receipt, or
  -- a platform paying ahead — not a reduction in what you are owed.
  WITH acc AS (
    SELECT s.channel,
           SUM(s.expected_fils)::bigint AS accrued,
           SUM(s.retired_fils)::bigint  AS retired
    FROM settlements s
    GROUP BY s.channel
  ),
  unplaced AS (
    SELECT sp.channel,
           SUM(sp.amount_fils - COALESCE(al.placed, 0))::bigint AS unplaced
    FROM settlement_payments sp
    LEFT JOIN (
      SELECT settlement_payment_id, SUM(amount_fils)::bigint AS placed
      FROM settlement_allocations GROUP BY settlement_payment_id
    ) al ON al.settlement_payment_id = sp.id
    -- Only money that was MEANT to retire a day. A delivery per-order
    -- commission is already inside `expected_fils`, so it is not unplaced.
    WHERE sp.kind = 'payout'
       OR fee_is_additional_to_accrual(sp.channel, sp.fee_kind)
    GROUP BY sp.channel
  )
  SELECT a.channel,
         a.accrued,
         a.retired,
         (a.accrued - a.retired)::bigint,
         COALESCE(u.unplaced, 0)
  FROM acc a
  LEFT JOIN unplaced u ON u.channel = a.channel
  ORDER BY a.channel;
$$;

COMMENT ON FUNCTION settlement_receivable_summary() IS
  'Per channel: accrued, retired, what is still owed (accrued - retired), and '
  'separately any money that arrived which no accrued day was waiting for. A '
  'fee the provider kept retires the day it was kept from, so it reduces what '
  'is owed rather than counting as money still coming.';

REVOKE EXECUTE ON FUNCTION public.settlement_receivable_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.settlement_receivable_summary() TO authenticated;


-- ===========================================================================
-- 22/23  20260817_definer_search_path.sql
-- ===========================================================================
\echo '  [22/23] 20260817_definer_search_path.sql'

-- ============================================================================
-- Rush OS — Close a privilege-escalation vector in the RLS predicates
--
-- `is_owner()` and `is_pos_manager()` are the functions every RLS policy in
-- this application is written in terms of. Both are SECURITY DEFINER with
--
--     SET search_path TO 'public'
--
-- and that is not safe. Postgres searches the TEMPORARY schema first unless
-- `pg_temp` is named explicitly in search_path — before pg_catalog, before
-- everything. `is_owner()` reads `profiles`, an unqualified relation name. So a
-- caller who can create a temporary table can hand the function a different
-- `profiles` and be told they are the owner.
--
-- Demonstrated on a seeded staging database, as a signed-in worker:
--
--     SET ROLE authenticated;                       -- worker's JWT claim set
--     SELECT count(*) FROM settlements;             -- 0
--     CREATE TEMP TABLE profiles (id uuid, role text);
--     INSERT INTO profiles VALUES (auth.uid(), 'owner');
--     SELECT is_owner();                            -- true
--     SELECT count(*) FROM settlements;             -- 804
--     SELECT count(*) FROM expenses;                -- 40
--     SELECT count(*) FROM cash_movements;          -- 528
--
-- Three lines of SQL and the whole financial surface opens: settlements,
-- expenses, the cash ledger. CLAUDE.md puts permission enforcement in the
-- database precisely so that hiding a page in the UI is not the control, and
-- this undoes that for every table at once.
--
-- HOW REACHABLE IS IT, HONESTLY
-- Not through the app as it stands. A worker holds a JWT, talks to PostgREST,
-- and PostgREST does not execute DDL — there is no way to create a temp table
-- over that surface. It is reachable by anything that can run SQL as
-- `authenticated`: a direct database connection, a future RPC that creates a
-- temp table for its own working set, or any SQL-over-HTTP path added later.
-- `authenticated` does hold the TEMPORARY privilege on the database (checked).
--
-- So this is a latent vector rather than an open door. It is also the same
-- defect that was found and fixed in `covering_restatement` during the
-- pre-deployment review — and fixing it there while leaving it in the two
-- functions that gate every policy in the application would make no sense.
--
-- THE FIX
-- Name `pg_temp` LAST. Listed explicitly it goes where it is written, so it
-- sits after `public` and can shadow nothing. Omitting it is what puts it
-- first; this is the one case where writing more makes the search path
-- narrower.
--
-- `handle_new_user` and `promote_first_user` get the same treatment. They run
-- as triggers on sign-up and write to `profiles`, so a shadowed `profiles`
-- there would mean a new account's role landing in a temp table and the real
-- row never being written.
--
-- Defence in depth, which a migration cannot portably do because it needs the
-- database name: the owner may also run, in the Supabase SQL editor,
--     REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;
-- That removes the capability rather than the shadowing. It is not required
-- once the functions name pg_temp, and it can break an extension that uses
-- temp tables, so it is a choice and not part of this migration.
-- ============================================================================

ALTER FUNCTION public.is_owner()         SET search_path = public, pg_temp;
ALTER FUNCTION public.is_pos_manager()   SET search_path = public, pg_temp;
ALTER FUNCTION public.handle_new_user()  SET search_path = public, pg_temp;
ALTER FUNCTION public.promote_first_user() SET search_path = public, pg_temp;

-- A guard, so this cannot regress unnoticed. Any SECURITY DEFINER function in
-- `public` whose search_path does not name pg_temp fails the migration — which
-- means a future definer function written the unsafe way cannot be deployed.
DO $guard$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(p.proname, ', ' ORDER BY p.proname) INTO v_bad
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prosecdef
    AND NOT EXISTS (
      SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
      WHERE cfg LIKE 'search_path=%' AND cfg LIKE '%pg_temp%');

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'These SECURITY DEFINER functions do not name pg_temp in search_path, so '
      'a temporary table can shadow the relations they read: %. Add '
      '"SET search_path = public, pg_temp".', v_bad;
  END IF;
END $guard$;


-- ===========================================================================
-- 23/23  20260818_worker_view_grants.sql
-- ===========================================================================
\echo '  [23/23] 20260818_worker_view_grants.sql'

-- ============================================================================
-- Rush OS — Take the worker views away from `anon`, and make them read-only
--
-- Four views exist so a worker can read operational data without ever reaching
-- a cost column:
--
--     inventory_items_worker      (no stock_value_fils, default_cost_fils, …)
--     purchases_worker            (no total_fils, unit_cost_fils, paid_method)
--     purchase_items_worker       (no unit_cost_fils, line_total_fils)
--     delivery_platforms_worker   (no commission_bps, fixed_fee_fils)
--
-- The design is right and the column lists are right — checked, none of the
-- four exposes a cost, price, margin or fils column. Each is declared
-- `WITH (security_invoker = false)` on purpose, so it reads as its owner and
-- therefore past the owner-only RLS on its base table. That is the mechanism
-- that lets a worker see inventory at all, since `inventory_items` has no
-- worker policy — deliberately, because RLS is row-level and a worker policy
-- on the base table would hand over the cost columns with the rows.
--
-- WHAT IS WRONG
-- Each migration that created one of these views ended with the correct
-- intent:
--
--     GRANT SELECT ON inventory_items_worker TO authenticated;
--
-- but a GRANT only ever adds. Supabase ships with
--
--     ALTER DEFAULT PRIVILEGES IN SCHEMA public
--       GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
--
-- so by the time that line ran, the view already held the full
-- INSERT/SELECT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER set for `anon` and
-- `authenticated` both. The explicit `GRANT SELECT` was a subset of what was
-- already there: it added nothing and, crucially, took nothing away.
--
-- Verified against production, read-only, in the catalog:
--
--     view                       security_invoker  anon  anon    anon
--                                                  SELECT UPDATE  DELETE
--     delivery_platforms_worker  false             t      t       t
--     inventory_items_worker     false             t      t       t
--     purchase_items_worker      false             t      t       t
--     purchases_worker           false             t      t       t
--
-- Two consequences, and the second is the serious one.
--
-- 1. READ WITHOUT SIGNING IN. `anon` is the role an unauthenticated caller
--    holds — a browser with nothing but the publishable key. On the rehearsal
--    database, as `anon`: 69 inventory items with their stock levels, 151
--    purchase headers, 228 purchase lines, 4 delivery platforms. No money, but
--    not nothing: supplier ids, what the shop stocks, how much of it there is.
--
-- 2. WRITE THAT BYPASSES RLS. All four are simple single-table or
--    single-join views with no aggregate, so Postgres makes them
--    auto-updatable; and because `security_invoker = false`, a write through
--    one executes with the view owner's rights, which is to say past RLS.
--    Demonstrated on the rehearsal database, as `anon`, inside a transaction
--    that was rolled back:
--
--        SET ROLE anon;
--        UPDATE inventory_items_worker SET stock_base_qty = 0;
--        -- UPDATE 69
--
--    Every item's stock to zero, from a role that has not logged in. The same
--    shape reaches `purchases` and `purchase_items` through their views.
--
-- HOW REACHABLE IS IT, HONESTLY
-- More reachable than the `is_owner()` defect fixed in `20260817`, which
-- needed the ability to run DDL. This one needs no DDL and no account: it is
-- an ordinary PostgREST request. PostgREST exposes views in the `public`
-- schema alongside tables, serves unauthenticated requests as `anon`, and
-- honours writes to an auto-updatable view. The publishable key is in the
-- browser bundle of every deployment by design, so it is not a secret.
--
-- The HTTP path has NOT been exercised, and will not be against production:
-- proving a destructive write by performing it is not a test. It is proved at
-- the layer where it is decided — the grants, which are what PostgREST obeys —
-- and `scripts/staging.sh anon-probe` runs the read and the rejected write
-- over real PostgREST against staging.
--
-- THE FIX
-- Revoke the lot and grant back only what the application uses. Every call
-- site in `src/repositories/` is a `.select()`; nothing writes through these
-- views, so SELECT for `authenticated` is the whole requirement.
--
-- `security_invoker` is deliberately left `false`. Turning it on would make
-- the views respect RLS and immediately return nothing to a worker, and the
-- only way to give the rows back would be a worker policy on the base tables —
-- which is exactly the cost exposure these views exist to prevent. The right
-- control for a view that reads past RLS is that it is read-only and that only
-- a signed-in role can read it.
-- ============================================================================

REVOKE ALL ON public.inventory_items_worker    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.purchases_worker          FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.purchase_items_worker     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.delivery_platforms_worker FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.inventory_items_worker    TO authenticated;
GRANT SELECT ON public.purchases_worker          TO authenticated;
GRANT SELECT ON public.purchase_items_worker     TO authenticated;
GRANT SELECT ON public.delivery_platforms_worker TO authenticated;

-- `service_role` keeps its full access. It is the key that is never shipped to
-- a browser, and server-side maintenance legitimately needs it.

-- A guard, so the next view added to this schema cannot inherit the same hole.
-- Any view in `public` that reads past RLS (`security_invoker` off) and is
-- readable by `anon`, or writable by `anon` or `authenticated`, fails the
-- migration. The default privileges that caused this are a property of the
-- Supabase project rather than of this repository, so they will keep
-- over-granting every new view; this is what notices.
DO $guard$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(
           c.relname || ' (' ||
           concat_ws(', ',
             CASE WHEN has_table_privilege('anon', c.oid, 'SELECT')
                  THEN 'anon can read' END,
             CASE WHEN has_table_privilege('anon', c.oid, 'INSERT')
                    OR has_table_privilege('anon', c.oid, 'UPDATE')
                    OR has_table_privilege('anon', c.oid, 'DELETE')
                  THEN 'anon can write' END,
             CASE WHEN has_table_privilege('authenticated', c.oid, 'INSERT')
                    OR has_table_privilege('authenticated', c.oid, 'UPDATE')
                    OR has_table_privilege('authenticated', c.oid, 'DELETE')
                  THEN 'authenticated can write' END) || ')',
           '; ' ORDER BY c.relname)
    INTO v_bad
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('v', 'm')
    AND COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                  WHERE option_name = 'security_invoker'), 'false') <> 'true'
    AND (has_table_privilege('anon', c.oid, 'SELECT')
      OR has_table_privilege('anon', c.oid, 'INSERT')
      OR has_table_privilege('anon', c.oid, 'UPDATE')
      OR has_table_privilege('anon', c.oid, 'DELETE')
      OR has_table_privilege('authenticated', c.oid, 'INSERT')
      OR has_table_privilege('authenticated', c.oid, 'UPDATE')
      OR has_table_privilege('authenticated', c.oid, 'DELETE'));

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION
      'These views read past RLS (security_invoker is off) and are over-granted, '
      'so PostgREST will serve them to callers RLS would have stopped: %. '
      'REVOKE ALL FROM PUBLIC, anon, authenticated and GRANT SELECT TO '
      'authenticated, or set security_invoker = true and write a policy.', v_bad;
  END IF;
END $guard$;


-- ===========================================================================
-- Record the migrations, so a future Supabase CLI does not try to re-apply them
-- ===========================================================================
\echo '  recording migration history'

INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260727', 'expense_edit');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260728', 'expense_three_dates');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260729', 'idempotency_and_references');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260730', 'atomic_cash_transfer');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260731', 'expense_audit_integrity');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260801', 'optional_cash_count');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260802', 'atomic_closing_approval');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260803', 'dated_balance_check');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260804', 'inventory_cost_history');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260805', 'atomic_purchase_edit');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260806', 'cost_restatement');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260807', 'settlement_dates');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260808', 'delivery_rate_history');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260809', 'platform_fee_kinds');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260810', 'settlement_allocations');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260811', 'opening_balances');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260812', 'owner_capital');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260813', 'bank_reconciliation');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260814', 'period_lock');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260815', 'net_sales_rename');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260816', 'allocation_backfill');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260817', 'definer_search_path');
INSERT INTO supabase_migrations.schema_migrations (version, name)
  VALUES ('20260818', 'worker_view_grants');

-- ---------------------------------------------------------------------------
-- Post-flight: say out loud what landed, before the commit
-- ---------------------------------------------------------------------------
DO $postflight$
DECLARE
  v_recorded  int;
  v_allocs    int;
  v_retired   int;
BEGIN
  SELECT count(*) INTO v_recorded
  FROM supabase_migrations.schema_migrations
  WHERE version IN ('20260727','20260728','20260729','20260730','20260731','20260801','20260802','20260803','20260804','20260805','20260806','20260807','20260808','20260809','20260810','20260811','20260812','20260813','20260814','20260815','20260816','20260817','20260818');

  IF v_recorded <> 23 THEN
    RAISE EXCEPTION 'Expected 23 migrations recorded, found %. Rolling back.', v_recorded;
  END IF;

  SELECT count(*) INTO v_allocs  FROM settlement_allocations;
  SELECT count(*) INTO v_retired FROM settlements WHERE status = 'received';

  RAISE NOTICE '';
  RAISE NOTICE 'All 23 migrations applied and recorded.';
  RAISE NOTICE 'Settlement allocation ledger: % rows, % days fully retired.',
               v_allocs, v_retired;
  RAISE NOTICE 'Nothing is live until the COMMIT on the next line succeeds.';
END $postflight$;

COMMIT;

\echo ''
\echo 'Committed. Production is now on migration 20260818.'
