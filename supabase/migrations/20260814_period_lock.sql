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
