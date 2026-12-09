-- ============================================================================
-- Rush OS — approving an inventory count is one transaction
-- ============================================================================
--
-- Approving a 68-item count wrote, one PostgREST call at a time:
--
--   per line:  update inventory_items          (the shelf)
--              insert inventory_cost_history   (the row that explains it)
--              update inventory_count_items    (the line's value)
--              insert inventory_usage          (the COGS row)
--   finally:   update inventory_counts         (the status)
--
-- That is up to 273 separate writes with no transaction around them. A failure
-- part-way left some items reconciled and the rest not, the count still
-- `needs_review`, and — because the shelf and its history row are two calls —
-- possibly an item whose quantity moved with nothing in the ledger to explain
-- it. Pressing approve again then applied the finished lines a SECOND time, on
-- top of adjustments already made.
--
-- Same shape as `update_purchase_with_effects` (20260805), and the same
-- division of labour. Business logic stays in TypeScript: which position the
-- count is measured against, the variance, the unit cost chain
-- (`fallbackUnitCostFils`), whether a zero-variance line writes anything at
-- all. All of that is computed in src/services/inventory-count.ts and passed in
-- as a plan. This function is the applier — it decides nothing about the
-- numbers, and it is where the writes become one transaction.
--
-- What it DOES decide, from state it reads under its own locks:
--
--   1. Whether the count may be approved at all. The status is read FOR UPDATE,
--      so two concurrent approvals queue; the second finds the status already
--      moved and is refused. That is also what makes a retry safe.
--   2. Whether the plan's arithmetic still holds. Every figure in the plan was
--      computed from a position read earlier, over a separate connection. The
--      guard re-checks those inputs here, with the item rows locked, and
--      refuses the whole transaction if anything moved. Checking before the
--      writes (as the service also does, against the fingerprint the owner's
--      page carried) cannot close that window on its own: a POS import landing
--      between the check and the first write would be silently overwritten.

-- ----------------------------------------------------------------------------
-- Apply a count's reconciliation
-- ----------------------------------------------------------------------------
-- p_lines is the plan, each element:
--   { line_id, inventory_item_id, value_fils, writes_stock, qty_delta,
--     value_delta, unit_cost_fils, occurred_on, qty_before, value_before,
--     usage: { qty_base, cogs_fils, usage_class } | null }
--
--   writes_stock false with a usage object is the one odd case, and it is
--   deliberate: restoring a line that was excluded with its stock KEPT puts the
--   ledger rows back without moving the shelf again.
--
-- p_guard describes the inputs the plan was computed from:
--   { max_seq, pending_purchases[], pending_waste[], receipt_dates[] }
--
--   Live stock per item is guarded per line (qty_before / value_before), which
--   catches any landed movement. The four here catch what landed stock does
--   not: a ledger row that nets to zero, a pending receipt or waste entry
--   appearing or being approved away, and a purchase whose `purchased_on` was
--   edited — each of which moves the expected position without moving the shelf.
CREATE OR REPLACE FUNCTION public.apply_count_approval(
  p_count_id      uuid,
  p_reviewed_by   uuid,
  p_lines         jsonb,
  p_guard         jsonb,
  p_expect_status text,
  p_set_status    text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_status   text;
  v_item_ids uuid[];
  v_applied  int;
BEGIN
  IF jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'The count plan must be an array';
  END IF;
  IF jsonb_array_length(p_lines) = 0 THEN
    RETURN;
  END IF;

  -- 1. The count, locked. Two approvals of the same count now queue here, and
  --    the loser sees the status the winner left behind.
  SELECT status INTO v_status
    FROM inventory_counts WHERE id = p_count_id FOR UPDATE;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'Count not found';
  END IF;
  IF v_status <> p_expect_status THEN
    RAISE EXCEPTION
      'COUNT_NOT_PENDING: this count is %, not % — it may already have been reviewed',
      v_status, p_expect_status;
  END IF;

  SELECT array_agg(DISTINCT (l->>'inventory_item_id')::uuid)
    INTO v_item_ids
    FROM jsonb_array_elements(p_lines) AS l;

  -- 2. Lock every item the plan touches, in id order so two counts sharing
  --    items cannot deadlock against each other.
  PERFORM 1 FROM inventory_items
   WHERE id = ANY(v_item_ids) ORDER BY id FOR UPDATE;

  -- 3. The guard. Anything here failing means the plan was computed against a
  --    position that has since moved, so every figure in it is suspect and the
  --    whole transaction is abandoned.
  PERFORM public.check_count_guard(v_item_ids, p_guard);

  -- 4. Apply the lines.
  v_applied := public.apply_count_plan_lines(p_count_id, p_lines);

  -- 5. The status, last, so a failure anywhere above leaves the count exactly
  --    as the owner found it.
  UPDATE inventory_counts
     SET status      = p_set_status::review_status,
         reviewed_by = p_reviewed_by,
         reviewed_at = now(),
         updated_at  = now()
   WHERE id = p_count_id;
END;
$$;

COMMENT ON FUNCTION public.apply_count_approval IS
  'Apply a count reconciliation plan computed in the service, in one '
  'transaction: the shelf, its cost-history row, each line''s value, the usage '
  'rows and the status. Locks the count and every item it touches, refuses a '
  'count that is not in the expected status (so a retry or a concurrent '
  'approval cannot adjust twice), and refuses the whole plan if the position it '
  'was computed from has moved. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.apply_count_approval(
  uuid, uuid, jsonb, jsonb, text, text
) TO authenticated;

-- ----------------------------------------------------------------------------
-- Internal: the staleness guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_count_guard(
  p_item_ids uuid[],
  p_guard    jsonb
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_seq  bigint;
  v_got  text[];
  v_want text[];
BEGIN
  IF p_guard IS NULL OR p_guard = 'null'::jsonb THEN
    RETURN;
  END IF;

  SELECT coalesce(max(seq), 0) INTO v_seq
    FROM inventory_cost_history WHERE inventory_item_id = ANY(p_item_ids);
  IF v_seq <> (p_guard->>'max_seq')::bigint THEN
    RAISE EXCEPTION
      'COUNT_PREVIEW_STALE: stock moved while this count was being approved '
      '(ledger at %, expected %)', v_seq, p_guard->>'max_seq';
  END IF;

  -- Receipts still awaiting approval: on the shelf, not in the ledger.
  SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
    SELECT DISTINCT p.id::text || ':' || p.purchased_on::text AS x
      FROM purchase_items pi
      JOIN purchases p ON p.id = pi.purchase_id
     WHERE p.status = 'needs_review'
       AND pi.inventory_item_id = ANY(p_item_ids)
  ) s;
  SELECT coalesce(array_agg(y ORDER BY y), '{}') INTO v_want
    FROM jsonb_array_elements_text(
           coalesce(p_guard->'pending_purchases', '[]'::jsonb)) AS y;
  IF v_got <> v_want THEN
    RAISE EXCEPTION
      'COUNT_PREVIEW_STALE: the receipts awaiting approval changed while this '
      'count was being approved';
  END IF;

  -- Waste still awaiting approval: off the shelf, not in the ledger.
  SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
    SELECT DISTINCT w.id::text || ':' ||
           coalesce(w.effective_on, w.occurred_at::date)::text AS x
      FROM waste_logs w
     WHERE w.status = 'needs_review'
       AND w.inventory_item_id = ANY(p_item_ids)
  ) s;
  SELECT coalesce(array_agg(y ORDER BY y), '{}') INTO v_want
    FROM jsonb_array_elements_text(
           coalesce(p_guard->'pending_waste', '[]'::jsonb)) AS y;
  IF v_got <> v_want THEN
    RAISE EXCEPTION
      'COUNT_PREVIEW_STALE: the waste awaiting approval changed while this '
      'count was being approved';
  END IF;

  -- The dates landed receipts are attributed to. An edit to `purchased_on`
  -- re-dates a movement, which moves the expected position with the shelf
  -- untouched — the case that cannot be caught by looking at stock.
  SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
    SELECT DISTINCT p.id::text || ':' || p.purchased_on::text AS x
      FROM inventory_cost_history h
      JOIN purchases p ON p.id = h.source_id
     WHERE h.inventory_item_id = ANY(p_item_ids)
       AND h.source_type IN ('purchase', 'purchase_reverse')
  ) s;
  SELECT coalesce(array_agg(y ORDER BY y), '{}') INTO v_want
    FROM jsonb_array_elements_text(
           coalesce(p_guard->'receipt_dates', '[]'::jsonb)) AS y;
  IF v_got <> v_want THEN
    RAISE EXCEPTION
      'COUNT_PREVIEW_STALE: a receipt was re-dated while this count was being '
      'approved';
  END IF;
END;
$$;

-- Marks the helper internal, and then grants the one role that genuinely needs
-- it. The grant is NOT optional: neither apply_count_approval nor
-- apply_count_edit is SECURITY DEFINER, so Postgres checks EXECUTE on this
-- nested call against the CALLER, which is `authenticated`. On Supabase the
-- project's default privileges would supply that grant anyway (see
-- supabase/dev-shim.sql for the measured ACL); stating it here means the
-- migration also stands up on a plain Postgres, which is what the disposable
-- dev cluster and the staging rehearsal run on.
--
-- Safe to grant: the function only reads and raises. It writes nothing, and the
-- rows it reads are RLS-filtered for the caller.
REVOKE EXECUTE ON FUNCTION public.check_count_guard(uuid[], jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_count_guard(uuid[], jsonb)
  TO authenticated;

-- ----------------------------------------------------------------------------
-- Internal: apply the plan's lines
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_count_plan_lines(
  p_count_id uuid,
  p_lines    jsonb
) RETURNS int
LANGUAGE plpgsql
AS $$
DECLARE
  v_line    record;
  v_qty     numeric;
  v_value   bigint;
  v_applied int := 0;
BEGIN
  -- Per-line: the position the plan's deltas were computed against. A variance
  -- that writes the shelf to exactly zero depends on this to the fil — the
  -- plan carries `-value_before` as its delta.
  FOR v_line IN
    SELECT (l->>'line_id')::uuid            AS line_id,
           (l->>'inventory_item_id')::uuid  AS item_id,
           (l->>'value_fils')::bigint       AS value_fils,
           coalesce((l->>'writes_stock')::boolean, false) AS writes_stock,
           (l->>'qty_delta')::numeric       AS qty_delta,
           (l->>'value_delta')::bigint      AS value_delta,
           NULLIF(l->>'unit_cost_fils', '')::numeric AS unit_cost_fils,
           (l->>'occurred_on')::date        AS occurred_on,
           (l->>'qty_before')::numeric      AS qty_before,
           (l->>'value_before')::bigint     AS value_before,
           l->'usage'                       AS usage
      FROM jsonb_array_elements(p_lines) AS l
  LOOP
    SELECT stock_base_qty, stock_value_fils INTO v_qty, v_value
      FROM inventory_items WHERE id = v_line.item_id;

    -- Gone for good since submission. The service skips these too; it is not a
    -- reason to abandon the other 67 lines.
    IF v_qty IS NULL THEN
      CONTINUE;
    END IF;

    IF v_line.qty_before IS NOT NULL
       AND (v_qty <> v_line.qty_before OR v_value <> v_line.value_before) THEN
      RAISE EXCEPTION
        'COUNT_PREVIEW_STALE: item % held %/% when the figures were computed and '
        'holds %/% now', v_line.item_id, v_line.qty_before,
        v_line.value_before, v_qty, v_value;
    END IF;

    IF v_line.writes_stock THEN
      PERFORM public.apply_stock_delta(
        v_line.item_id,
        v_line.qty_delta,
        v_line.value_delta,
        'count',
        p_count_id,
        v_line.occurred_on,
        v_line.unit_cost_fils,
        'reconciled to a physical count',
        -- A count does not set the fallback unit cost. It moves a quantity at
        -- a price the item already carried; refreshing the fallback from it
        -- would let a count quietly re-rate future shortfalls.
        false
      );
    END IF;

    UPDATE inventory_count_items
       SET value_fils = v_line.value_fils
     WHERE id = v_line.line_id;

    IF v_line.usage IS NOT NULL AND jsonb_typeof(v_line.usage) = 'object' THEN
      INSERT INTO inventory_usage (
        occurred_on, source_type, source_id, inventory_item_id,
        qty_base, cogs_fils, usage_class
      ) VALUES (
        v_line.occurred_on, 'count', p_count_id, v_line.item_id,
        (v_line.usage->>'qty_base')::numeric,
        (v_line.usage->>'cogs_fils')::bigint,
        v_line.usage->>'usage_class'
      );
    END IF;

    v_applied := v_applied + 1;
  END LOOP;

  RETURN v_applied;
END;
$$;

COMMENT ON FUNCTION public.apply_count_plan_lines IS
  'Internal: write one count plan''s lines — the shelf, the cost-history row, '
  'the line value and the usage row — refusing any line whose item no longer '
  'holds the position the plan was computed against.';

-- Same reason as check_count_guard: the entry points are caller-rights, so
-- `authenticated` needs EXECUTE here or no count can be approved or corrected.
--
-- Granting it adds no reach, because RLS decides what actually moves:
-- `inventory_items`, `inventory_cost_history` and `inventory_usage` each carry
-- owner/pos_manager policies with USING AND WITH CHECK and no worker policy, so
-- a worker calling this directly writes nothing — proven in
-- supabase/tests/function_privileges.sql — while an owner or pos_manager can
-- already write those tables directly under those same policies. What this
-- function adds over doing that by hand is the row lock and the position
-- guard, not permission.
REVOKE EXECUTE ON FUNCTION public.apply_count_plan_lines(uuid, jsonb)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_count_plan_lines(uuid, jsonb)
  TO authenticated;

-- ----------------------------------------------------------------------------
-- Take a count's stock effect back out
-- ----------------------------------------------------------------------------
-- Used by voiding an approved count and by editing one. Reads the count's own
-- usage rows and adds back exactly what they say was consumed, then drops them.
-- No arithmetic to decide: the reversal of a recorded movement is the movement
-- negated, on the business date it was booked to, so reverting a count booked
-- to last month takes it out of last month.
--
-- Cost-history rows are NOT deleted — that ledger is a positional chain and a
-- reversal is appended as its own movement (see inventory-cost-history.ts).
CREATE OR REPLACE FUNCTION public.revert_count_stock(
  p_count_id uuid
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_row record;
BEGIN
  PERFORM 1 FROM inventory_counts WHERE id = p_count_id FOR UPDATE;

  FOR v_row IN
    SELECT u.inventory_item_id, u.qty_base, u.cogs_fils, u.occurred_on
      FROM inventory_usage u
     WHERE u.source_type = 'count' AND u.source_id = p_count_id
     ORDER BY u.inventory_item_id
  LOOP
    PERFORM public.apply_stock_delta(
      v_row.inventory_item_id,
      -- Usage is positive for stock consumed, so putting it back is a plus.
      v_row.qty_base,
      v_row.cogs_fils,
      'count',
      p_count_id,
      v_row.occurred_on,
      NULL,
      'count reverted',
      false
    );
  END LOOP;

  DELETE FROM inventory_usage
   WHERE source_type = 'count' AND source_id = p_count_id;
END;
$$;

COMMENT ON FUNCTION public.revert_count_stock IS
  'Reverse an approved count''s stock effect in one transaction, from its own '
  'usage rows, and delete them. Cost-history rows are kept and the reversal is '
  'appended. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.revert_count_stock(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- Edit a count, and rebuild its effects
-- ----------------------------------------------------------------------------
-- Correcting an APPROVED count was three steps over three connections: revert
-- its stock, replace its lines, re-run the reconciliation. A failure after the
-- first left the count still marked approved with its stock reverted and its
-- usage rows deleted — the books short by the whole variance it had booked,
-- and nothing on the page to say so. That is the one window this function
-- closes; it is also used for a pending edit, where there is no stock effect
-- but the notes, the business date and the lines should still move together.
--
-- The plan is computed in the service BEFORE anything is written, against the
-- position the revert WILL leave behind — derived there by adding the count's
-- own usage rows back, which is exactly what the revert does. The per-line
-- `qty_before` check then confirms that derivation against the real row once
-- the revert has happened, so a mistake in it cannot be applied.
--
-- p_lines is the replacement line set, each element:
--   { id, inventory_item_id, expected_base_qty, counted_base_qty,
--     variance_base_qty, excluded_at, excluded_by, excluded_kept_stock }
--
-- p_plan is the reconciliation plan, in the shape apply_count_approval takes.
-- p_set_status NULL leaves the status and reviewer alone (the pending case).
CREATE OR REPLACE FUNCTION public.apply_count_edit(
  p_count_id      uuid,
  p_reviewed_by   uuid,
  p_notes         text,
  p_effective_on  date,
  p_lines         jsonb,
  p_plan          jsonb,
  p_guard         jsonb,
  p_expect_status text,
  p_set_status    text,
  p_revert_first  boolean
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_status   text;
  v_item_ids uuid[];
  v_expected int;
  v_inserted int;
BEGIN
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'A count must keep at least one line';
  END IF;
  IF jsonb_typeof(p_plan) <> 'array' THEN
    RAISE EXCEPTION 'The count plan must be an array';
  END IF;

  -- 1. The count, locked, so an edit and an approval cannot interleave.
  SELECT status INTO v_status
    FROM inventory_counts WHERE id = p_count_id FOR UPDATE;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'Count not found';
  END IF;
  IF v_status <> p_expect_status THEN
    RAISE EXCEPTION
      'COUNT_NOT_PENDING: this count is %, not % — it may already have been reviewed',
      v_status, p_expect_status;
  END IF;

  -- 2. Lock every item either the old lines or the new ones touch, in id
  --    order. The old lines matter because reverting moves their stock.
  SELECT array_agg(DISTINCT id) INTO v_item_ids FROM (
    SELECT (l->>'inventory_item_id')::uuid AS id
      FROM jsonb_array_elements(p_lines) AS l
    UNION
    SELECT inventory_item_id FROM inventory_count_items
     WHERE count_id = p_count_id
  ) s;

  PERFORM 1 FROM inventory_items
   WHERE id = ANY(v_item_ids) ORDER BY id FOR UPDATE;

  -- 3. The guard, before the revert touches anything: the plan was computed
  --    from the ledger as it stands now.
  PERFORM public.check_count_guard(v_item_ids, p_guard);

  -- 4. Take the old effect off.
  IF p_revert_first THEN
    PERFORM public.revert_count_stock(p_count_id);
  END IF;

  -- 5. The header.
  UPDATE inventory_counts
     SET notes        = p_notes,
         effective_on = p_effective_on,
         updated_at   = now()
   WHERE id = p_count_id;

  -- 6. The lines. Replaced wholesale, ids and all, so the plan computed in the
  --    service can address them.
  DELETE FROM inventory_count_items WHERE count_id = p_count_id;

  INSERT INTO inventory_count_items (
    id, count_id, inventory_item_id, expected_base_qty, counted_base_qty,
    variance_base_qty, value_fils, excluded_at, excluded_by,
    excluded_kept_stock
  )
  SELECT (l->>'id')::uuid,
         p_count_id,
         (l->>'inventory_item_id')::uuid,
         (l->>'expected_base_qty')::numeric,
         (l->>'counted_base_qty')::numeric,
         (l->>'variance_base_qty')::numeric,
         0,
         NULLIF(l->>'excluded_at', '')::timestamptz,
         NULLIF(l->>'excluded_by', '')::uuid,
         CASE WHEN NULLIF(l->>'excluded_kept_stock', '') IS NULL THEN NULL
              ELSE (l->>'excluded_kept_stock')::boolean END
    FROM jsonb_array_elements(p_lines) AS l;

  -- Every line asked for must be there. A policy silently filtering one would
  -- leave the count describing a shelf it no longer lists.
  v_expected := jsonb_array_length(p_lines);
  SELECT count(*) INTO v_inserted
    FROM inventory_count_items WHERE count_id = p_count_id;
  IF v_inserted <> v_expected THEN
    RAISE EXCEPTION 'expected % count lines, found %', v_expected, v_inserted;
  END IF;

  -- 7. Put the new effect on.
  PERFORM public.apply_count_plan_lines(p_count_id, p_plan);

  -- 8. The status, last.
  IF p_set_status IS NOT NULL THEN
    UPDATE inventory_counts
       SET status      = p_set_status::review_status,
           reviewed_by = p_reviewed_by,
           reviewed_at = now(),
           updated_at  = now()
     WHERE id = p_count_id;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.apply_count_edit IS
  'Correct a count in one transaction: revert its stock effect (for an approved '
  'count), replace its header and lines, and re-apply a plan computed in the '
  'service against the position the revert leaves. A failure anywhere leaves '
  'the count, its lines and the shelf exactly as they were. Runs as the caller, '
  'so RLS applies.';

GRANT EXECUTE ON FUNCTION public.apply_count_edit(
  uuid, uuid, text, date, jsonb, jsonb, jsonb, text, text, boolean
) TO authenticated;
