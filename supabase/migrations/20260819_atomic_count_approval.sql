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
  v_status     text;
  v_item_ids   uuid[];
  v_line       record;
  v_qty        numeric;
  v_value      bigint;
  v_seq        bigint;
  v_got        text[];
  v_want       text[];
  v_applied    int := 0;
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
  IF p_guard IS NOT NULL AND p_guard <> 'null'::jsonb THEN
    SELECT coalesce(max(seq), 0) INTO v_seq
      FROM inventory_cost_history WHERE inventory_item_id = ANY(v_item_ids);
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
         AND pi.inventory_item_id = ANY(v_item_ids)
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
         AND w.inventory_item_id = ANY(v_item_ids)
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
       WHERE h.inventory_item_id = ANY(v_item_ids)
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
  END IF;

  -- 4. Per-line: the position the plan's deltas were computed against. A
  --    variance that writes the shelf to exactly zero depends on this to the
  --    fil — the plan carries `-value_before` as its delta.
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
