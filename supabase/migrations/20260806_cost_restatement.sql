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
