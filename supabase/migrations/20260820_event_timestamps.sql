-- ============================================================================
-- When things actually happened
-- ============================================================================
--
-- Movements in this schema carry a DATE and no time. That is almost always
-- enough: a business date is what reports are keyed on, and `effective_on`
-- already lets a loss be reported on the day it belongs to rather than the day
-- it was typed in.
--
-- It is not enough in exactly one place. A delivery and a stock count dated on
-- the SAME day cannot be put in order, so the count cannot know whether those
-- goods were on the shelf it measured. The 4 December 2026 count is the worked
-- example: two dairy deliveries dated 2026-12-04, and the answer is worth
-- 26,545 fils across three lines. Until now the only way to settle it was to
-- ask the owner at approval time -- weeks after the fact, from memory, with a
-- wrong answer silently mis-booking the difference.
--
-- This migration adds the two things needed to stop asking:
--
--   1. `effective_at` -- the real moment an event happened, WHEN IT IS KNOWN.
--   2. `count_receipt_order` -- the owner's answer, saved, for the cases where
--      it is not known and never will be.
--
-- Nothing is backfilled and nothing is inferred. Every row that exists today
-- keeps `effective_at IS NULL`, which means precisely "nobody recorded this",
-- and the code falls back to exactly the behaviour it has now. A historical
-- count re-run after this migration books the same figures it would have booked
-- before it, to the fil, unless the owner explicitly records a time or an
-- answer. That property is what the regression tests pin.
--
-- Deliberately NOT touched: `effective_on` (still the sole authority for which
-- day a movement belongs to -- `effective_at` only orders events WITHIN a day),
-- `purchased_on`, `received_on`, `paid_on`, `counted_at` (still the submission
-- timestamp it has always been, so existing display and sorting are unchanged),
-- and every financial calculation.
-- ============================================================================


-- ---------------------------------------------------------------------------
-- 1. The real moment, where it is known
-- ---------------------------------------------------------------------------

ALTER TABLE purchases
  ADD COLUMN effective_at timestamptz;

COMMENT ON COLUMN purchases.effective_at IS
  'The moment the goods physically arrived, when recorded. NULL means it was '
  'never recorded -- the 157 rows that predate this column, and any entered '
  'without a time. Used ONLY to order this receipt against a stock count dated '
  'the same day; which day the stock lands on is still purchased_on.';

ALTER TABLE inventory_counts
  ADD COLUMN effective_at timestamptz;

COMMENT ON COLUMN inventory_counts.effective_at IS
  'The moment the shelves were actually counted, when recorded -- distinct '
  'from counted_at (when the worker submitted), created_at (when the row was '
  'written) and reviewed_at (when the owner approved). NULL means it was never '
  'recorded. Used ONLY to order the count against deliveries dated the same '
  'day; the business date is still effective_on.';

-- A partial index: the only queries that read this column are looking for the
-- rows that have a value, and on a shop this size the vast majority never will.
CREATE INDEX purchases_effective_at_idx
  ON purchases (effective_at)
  WHERE effective_at IS NOT NULL;


-- ---------------------------------------------------------------------------
-- 2. The owner's saved answer, where the moment is not known
-- ---------------------------------------------------------------------------
--
-- Previously this answer travelled with the approval request and was
-- deliberately thrown away, on the reasoning that a stored answer could go
-- stale and be silently reused. That reasoning had a cost the owner named
-- plainly: he was asked the same unanswerable question every time a count was
-- re-run, and two different re-run buttons could therefore book two different
-- sets of figures for the same count.
--
-- So it is saved now, and the staleness worry is handled where it actually
-- lives. A judgement about one specific pair of events does not rot:
-- (this count, this delivery) is fixed, and so is the right answer. What can
-- invalidate it is a change to one of the two events -- and correcting a
-- purchase's date or time now raises the same count-impact warning that
-- changing its quantity already does, with a re-run offered.
--
-- The row is the answer to one question about one pair, which is why the
-- primary key is the pair itself: asking again overwrites, it does not
-- accumulate.

CREATE TABLE count_receipt_order (
  count_id      uuid        NOT NULL REFERENCES inventory_counts (id) ON DELETE CASCADE,
  purchase_id   uuid        NOT NULL REFERENCES purchases (id)        ON DELETE CASCADE,
  -- TRUE: the goods arrived after the shelf was counted, so the count never
  -- saw them and they are unwound out of its expected position.
  -- FALSE: they were already on the shelf -- the default this records
  -- explicitly, so "the owner confirmed the default" is distinguishable from
  -- "nobody has been asked yet".
  arrived_after boolean     NOT NULL,
  decided_by    uuid        REFERENCES auth.users (id),
  decided_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (count_id, purchase_id)
);

COMMENT ON TABLE count_receipt_order IS
  'The owner''s saved answer to "did this delivery arrive before or after the '
  'shelf was counted?", for one (count, purchase) pair. Consulted FIRST, ahead '
  'of the two effective_at timestamps and ahead of the on-the-shelf default, '
  'so an answer given once is never asked for again and both re-run paths '
  'agree. Reporting-order only: it never moves a quantity or a value by itself.';

CREATE INDEX count_receipt_order_purchase_idx
  ON count_receipt_order (purchase_id);


-- ---------------------------------------------------------------------------
-- 3. Permissions
-- ---------------------------------------------------------------------------
--
-- Owner only, in both directions. This is a financial judgement recorded
-- against a count's variance: a worker cannot see count figures and must not
-- be able to shift what a count measured against. Same shape as the policies
-- on inventory_counts and inventory_count_items (20260707), which is where
-- `is_owner()` is already the gate.
--
-- No worker SELECT and no worker INSERT policy is created. With RLS enabled and
-- no permissive policy, a worker's reads return nothing and writes are refused
-- -- which is the intent, stated by omission rather than by a denying policy.

ALTER TABLE count_receipt_order ENABLE ROW LEVEL SECURITY;

CREATE POLICY count_receipt_order_owner_all ON count_receipt_order
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

GRANT SELECT, INSERT, UPDATE, DELETE ON count_receipt_order TO authenticated;


-- ---------------------------------------------------------------------------
-- 4. The staleness guard has to see a re-TIMED receipt, not only a re-dated one
-- ---------------------------------------------------------------------------
--
-- `check_count_guard` (20260819) already refuses an approval whose expected
-- position was computed from inputs that have since moved. One of those inputs
-- is `receipt_dates`: `id:purchased_on` per landed receipt, because editing
-- `purchased_on` re-dates a movement and so moves the expected position with
-- the shelf untouched -- the case stock alone cannot reveal.
--
-- `effective_at` is now a second input with exactly that property. Flipping a
-- same-day delivery from before the count to after it unwinds its quantity out
-- of the expected position without a single stock figure changing. Left out of
-- the guard, a time edited between the preview and the approval would be
-- applied silently, which is the failure mode the guard exists to prevent.
--
-- So the receipt term becomes `id:purchased_on:effective_at`. Both appliers
-- call this helper by name, so replacing it strengthens apply_count_approval
-- and apply_count_edit together, with neither of them touched. The signature is
-- unchanged, so the REVOKE/GRANT from 20260819 still stand.
--
-- The time is spelled as EPOCH MILLISECONDS, not as a timestamp literal, and
-- that is load-bearing. The TypeScript side builds this same string from what
-- PostgREST hands it -- an ISO-8601 string like `2026-12-01T19:00:00+00:00` --
-- while `effective_at::text` in Postgres renders `2026-12-01 19:00:00+00`.
-- Those two never compare equal, so a text rendering would make the guard
-- refuse every approval that has a timed receipt. An integer count of
-- milliseconds is the one spelling both languages produce identically, with no
-- zone text, no separator and no format to agree on: Postgres via
-- `extract(epoch ...)`, JavaScript via `Date.parse`.
--
-- `coalesce(..., '-')` keeps a NULL time distinguishable from a recorded one:
-- without it the whole term would collapse to NULL and array_agg would drop
-- the row, so a receipt gaining its FIRST recorded time would slip past.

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

  -- The date AND the recorded time landed receipts are attributed to. An edit
  -- to either re-orders a movement against the count with the shelf untouched.
  SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
    SELECT DISTINCT p.id::text || ':' || p.purchased_on::text || ':' ||
           coalesce((extract(epoch from p.effective_at) * 1000)::bigint::text,
                    '-') AS x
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
      'COUNT_PREVIEW_STALE: a receipt was re-dated or re-timed while this '
      'count was being approved';
  END IF;
END;
$$;


-- ---------------------------------------------------------------------------
-- 5. A pending receipt's recorded time is a guarded input too
-- ---------------------------------------------------------------------------
--
-- The `pending_purchases` term above spells a receipt awaiting approval as
-- `id:purchased_on`. A pending delivery is precisely the kind that gets counted
-- on its own day, so its time decides whether its quantity sits inside the
-- expected position -- and a time edited between the preview and the approval
-- would move that with no ledger row and no stock figure changing, which is the
-- one class of change the rest of the guard cannot see.
--
-- Replaced rather than added to, so there is one spelling of "which pending
-- receipts, as at what moment" instead of two lists that can disagree.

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

  -- Receipts still awaiting approval: on the shelf, not in the ledger. Their
  -- recorded arrival time is part of the term, for the reason above.
  SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
    SELECT DISTINCT p.id::text || ':' || p.purchased_on::text || ':' ||
           coalesce((extract(epoch from p.effective_at) * 1000)::bigint::text,
                    '-') AS x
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

  -- The date AND the recorded time landed receipts are attributed to. An edit
  -- to either re-orders a movement against the count with the shelf untouched.
  SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
    SELECT DISTINCT p.id::text || ':' || p.purchased_on::text || ':' ||
           coalesce((extract(epoch from p.effective_at) * 1000)::bigint::text,
                    '-') AS x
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
      'COUNT_PREVIEW_STALE: a receipt was re-dated or re-timed while this '
      'count was being approved';
  END IF;
END;
$$;


-- ---------------------------------------------------------------------------
-- 6. The count's own two ordering inputs
-- ---------------------------------------------------------------------------
--
-- `check_count_guard` is keyed on ITEMS, which is right for everything that
-- moves a shelf. Two inputs to the same arithmetic are keyed on the COUNT
-- instead, and so have nowhere to live there:
--
--   * the count's own `effective_at` -- one half of every same-day comparison;
--   * the saved answers in `count_receipt_order` -- which outrank the times.
--
-- Both decide whether a delivery's quantity is inside the expected position,
-- and neither touches stock, so the preview the owner read can be invalidated
-- by a change to either with every other guard term still matching. A second
-- browser tab correcting a time, or clearing a saved answer, between the
-- preview and the approval is the concrete case.
--
-- Separate function rather than a third parameter on check_count_guard: that
-- one is called by name from the appliers shipped in 20260819 and its grants
-- are keyed to its signature. A new function leaves it untouched.

CREATE OR REPLACE FUNCTION public.check_count_order_guard(
  p_count_id uuid,
  p_guard    jsonb
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_at   text;
  v_got  text[];
  v_want text[];
BEGIN
  IF p_guard IS NULL OR p_guard = 'null'::jsonb THEN
    RETURN;
  END IF;

  -- Absent from the guard entirely: a caller that predates these terms. Checked
  -- by `?` rather than by a NULL value, because '-' (no time recorded) is
  -- itself a meaningful value that must be verified.
  IF p_guard ? 'count_effective_at' THEN
    SELECT coalesce((extract(epoch from effective_at) * 1000)::bigint::text, '-')
      INTO v_at
      FROM inventory_counts WHERE id = p_count_id;
    IF v_at IS DISTINCT FROM (p_guard->>'count_effective_at') THEN
      RAISE EXCEPTION
        'COUNT_PREVIEW_STALE: the time this count was taken changed while it '
        'was being approved';
    END IF;
  END IF;

  IF p_guard ? 'receipt_order' THEN
    SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO v_got FROM (
      SELECT purchase_id::text || ':' ||
             CASE WHEN arrived_after THEN '1' ELSE '0' END AS x
        FROM count_receipt_order WHERE count_id = p_count_id
    ) s;
    SELECT coalesce(array_agg(y ORDER BY y), '{}') INTO v_want
      FROM jsonb_array_elements_text(
             coalesce(p_guard->'receipt_order', '[]'::jsonb)) AS y;
    IF v_got <> v_want THEN
      RAISE EXCEPTION
        'COUNT_PREVIEW_STALE: a saved delivery-ordering answer for this count '
        'changed while it was being approved';
    END IF;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.check_count_order_guard IS
  'Refuse a count plan whose two COUNT-scoped ordering inputs have moved since '
  'it was computed: the count''s own effective_at, and the saved answers in '
  'count_receipt_order. Both change which deliveries the expected position '
  'includes without moving any stock, so no item-keyed guard term can see them. '
  'CALL IT ONLY WITH THE inventory_counts ROW ALREADY LOCKED FOR UPDATE. It '
  'reads without locking, which is safe only because every writer of either '
  'input -- an UPDATE of the count row, or save_count_receipt_order, reachable '
  'only from the two appliers -- must take that same row lock first, so a '
  'concurrent change either commits before the lock and is caught here, or '
  'waits behind it. Called without the lock, the read is a plain READ '
  'COMMITTED snapshot and a change committing between it and the write would '
  'pass unseen.';

REVOKE EXECUTE ON FUNCTION public.check_count_order_guard(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_count_order_guard(uuid, jsonb)
  TO authenticated;


-- ---------------------------------------------------------------------------
-- 7. Saving the ordering answers is part of the approval, not a write after it
-- ---------------------------------------------------------------------------
--
-- The answers were written by the service immediately after the applier
-- returned. Two statements, two transactions: the stock adjustment could commit
-- and the answers then fail -- a browser closed, a token expired, a policy
-- refusal -- leaving an approved count whose figures depend on an answer that
-- no longer exists anywhere. The next re-run would silently fall back to the
-- derived or default ordering and book different figures from the ones the
-- owner approved.
--
-- So the answers move inside the appliers. Both gain a `p_receipt_order`
-- parameter and write it between applying the lines and setting the status: one
-- transaction over the shelf, the ledger, the answers and the status.
--
-- Each element: { purchase_id, arrived_after }. An empty array writes nothing
-- and deletes nothing -- a path that never showed the panel must not be read as
-- clearing answers the owner gave on a path that did.
--
-- The old signatures are DROPped rather than left in place: an added parameter
-- makes a second overload, and a six-argument call would then be ambiguous
-- between them. Dropping and recreating inside one migration transaction means
-- there is no moment when the function is missing.

-- The write itself, factored out so both appliers store answers identically and
-- there is one place where "an empty array changes nothing" is true.
--
-- SECURITY INVOKER (the default), so the owner-only RLS policy on
-- count_receipt_order applies exactly as it does to a direct write: a worker
-- calling an applier cannot save an ordering answer through it.

CREATE OR REPLACE FUNCTION public.save_count_receipt_order(
  p_count_id      uuid,
  p_decided_by    uuid,
  p_receipt_order jsonb
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_receipt_order IS NULL
     OR jsonb_typeof(p_receipt_order) <> 'array'
     OR jsonb_array_length(p_receipt_order) = 0 THEN
    RETURN;
  END IF;

  -- A null answer FORGETS the pair. "I no longer claim to know" is a third
  -- statement, distinct from before and after, and it is the way back out once
  -- a real arrival time has overtaken a judgement: delete the row and the
  -- recorded times decide. Writing `false` instead would be a claim the owner
  -- did not make.
  DELETE FROM count_receipt_order
   WHERE count_id = p_count_id
     AND purchase_id IN (
       SELECT (o->>'purchase_id')::uuid
         FROM jsonb_array_elements(p_receipt_order) AS o
        WHERE o->'arrived_after' = 'null'::jsonb
           OR o->'arrived_after' IS NULL
     );

  INSERT INTO count_receipt_order (
    count_id, purchase_id, arrived_after, decided_by, decided_at
  )
  SELECT p_count_id,
         (o->>'purchase_id')::uuid,
         (o->>'arrived_after')::boolean,
         p_decided_by,
         now()
    FROM jsonb_array_elements(p_receipt_order) AS o
   WHERE o->'arrived_after' IN ('true'::jsonb, 'false'::jsonb)
  ON CONFLICT (count_id, purchase_id) DO UPDATE
    SET arrived_after = EXCLUDED.arrived_after,
        decided_by    = EXCLUDED.decided_by,
        decided_at    = EXCLUDED.decided_at;
END;
$$;

COMMENT ON FUNCTION public.save_count_receipt_order IS
  'Upsert the owner''s delivery-ordering answers for one count. Called from '
  'inside apply_count_approval and apply_count_edit so the answers commit with '
  'the figures they produced. An empty array is a no-op, never a clear; an '
  'element whose arrived_after is null forgets that pair, so the recorded '
  'times decide it from then on.';

REVOKE EXECUTE ON FUNCTION public.save_count_receipt_order(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_count_receipt_order(uuid, uuid, jsonb)
  TO authenticated;


DROP FUNCTION IF EXISTS public.apply_count_approval(
  uuid, uuid, jsonb, jsonb, text, text
);

CREATE FUNCTION public.apply_count_approval(
  p_count_id      uuid,
  p_reviewed_by   uuid,
  p_lines         jsonb,
  p_guard         jsonb,
  p_expect_status text,
  p_set_status    text,
  p_receipt_order jsonb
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

  -- 2. The two count-scoped ordering inputs, checked whether or not there are
  --    lines to apply: an empty plan still saves answers and still sets the
  --    status, and both are wrong if the ordering moved underneath them.
  PERFORM public.check_count_order_guard(p_count_id, p_guard);

  IF jsonb_array_length(p_lines) > 0 THEN
    SELECT array_agg(DISTINCT (l->>'inventory_item_id')::uuid)
      INTO v_item_ids
      FROM jsonb_array_elements(p_lines) AS l;

    -- 3. Lock every item the plan touches, in id order so two counts sharing
    --    items cannot deadlock against each other.
    PERFORM 1 FROM inventory_items
     WHERE id = ANY(v_item_ids) ORDER BY id FOR UPDATE;

    -- 4. The guard. Anything here failing means the plan was computed against a
    --    position that has since moved, so every figure in it is suspect and
    --    the whole transaction is abandoned.
    PERFORM public.check_count_guard(v_item_ids, p_guard);

    -- 5. Apply the lines.
    v_applied := public.apply_count_plan_lines(p_count_id, p_lines);
  END IF;

  -- 6. The owner's ordering answers, in the same transaction as the figures
  --    they produced. An answer is never stored for an approval that failed.
  PERFORM public.save_count_receipt_order(p_count_id, p_reviewed_by, p_receipt_order);

  -- 7. The status, last, so a failure anywhere above leaves the count exactly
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
  'rows, the owner''s saved delivery-ordering answers and the status. Locks the '
  'count and every item it touches, refuses a count that is not in the expected '
  'status (so a retry or a concurrent approval cannot adjust twice), and '
  'refuses the whole plan if the position it was computed from has moved. An '
  'empty plan still saves the answers and sets the status. Runs as the caller, '
  'so RLS applies.';

GRANT EXECUTE ON FUNCTION public.apply_count_approval(
  uuid, uuid, jsonb, jsonb, text, text, jsonb
) TO authenticated;


-- ---------------------------------------------------------------------------
-- 8. The same, for correcting a count
-- ---------------------------------------------------------------------------
--
-- `apply_count_edit` gains the answers for the reason above, and the count's
-- own `effective_at` because correcting the time IS an edit: the owner opens
-- the panel, writes "I counted at 14:30", and the figures that follow from it
-- have to be rebuilt in the same transaction as the time itself. Saving the
-- time and re-running as two steps is the window this closes.
--
-- `p_set_effective_at` is not ceremony. Most edits touch the notes or a
-- quantity and say nothing about the time, and a plain `p_effective_at`
-- parameter could not tell "leave it as it is" from "clear it": both arrive as
-- NULL. Overwriting a recorded moment -- or inventing one -- because an
-- unrelated field was edited is precisely what must not happen, so the two are
-- separate: FALSE leaves the column untouched, TRUE writes exactly what was
-- passed, NULL included, which is how a wrong time is deliberately erased back
-- to "never recorded".

DROP FUNCTION IF EXISTS public.apply_count_edit(
  uuid, uuid, text, date, jsonb, jsonb, jsonb, text, text, boolean
);

CREATE FUNCTION public.apply_count_edit(
  p_count_id          uuid,
  p_reviewed_by       uuid,
  p_notes             text,
  p_effective_on      date,
  p_set_effective_at  boolean,
  p_effective_at      timestamptz,
  p_lines             jsonb,
  p_plan              jsonb,
  p_guard             jsonb,
  p_expect_status     text,
  p_set_status        text,
  p_revert_first      boolean,
  p_receipt_order     jsonb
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
  --    from the ledger, the times and the saved answers as they stand now.
  PERFORM public.check_count_guard(v_item_ids, p_guard);
  PERFORM public.check_count_order_guard(p_count_id, p_guard);

  -- 4. Take the old effect off.
  IF p_revert_first THEN
    PERFORM public.revert_count_stock(p_count_id);
  END IF;

  -- 5. The header. The moment the shelves were counted moves only when the
  --    caller says so -- see p_set_effective_at above.
  UPDATE inventory_counts
     SET notes        = p_notes,
         effective_on = p_effective_on,
         effective_at = CASE WHEN p_set_effective_at THEN p_effective_at
                             ELSE effective_at END,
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

  -- 8. The ordering answers the new effect was computed from.
  PERFORM public.save_count_receipt_order(p_count_id, p_reviewed_by, p_receipt_order);

  -- 9. The status, last.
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
  'count), replace its header and lines, re-apply a plan computed in the '
  'service against the position the revert leaves, and store the delivery- '
  'ordering answers that plan used. A failure anywhere leaves the count, its '
  'lines and the shelf exactly as they were. Runs as the caller, so RLS '
  'applies.';

GRANT EXECUTE ON FUNCTION public.apply_count_edit(
  uuid, uuid, text, date, boolean, timestamptz, jsonb, jsonb, jsonb, text,
  text, boolean, jsonb
) TO authenticated;


-- ---------------------------------------------------------------------------
-- 9. Correcting a delivery's time belongs in its edit transaction
-- ---------------------------------------------------------------------------
--
-- `update_purchase_with_effects` (20260805) already un-lands the old lines,
-- replaces them, re-lands the new ones and re-posts the payment as one
-- transaction. The arrival time is now one of the things an edit changes, and
-- it decides which deliveries an approved count's expected position includes,
-- so writing it separately would leave a failure able to move the time without
-- the quantities, or the other way round.
--
-- The body below is the 20260805 function verbatim, extracted rather than
-- retyped, with exactly two changes: the two trailing parameters, and
-- `effective_at` in the header UPDATE. Everything else -- the status gate, the
-- landed/unlanded decision, the line replacement, the payment reversal and the
-- row-count check -- is byte-identical to the deployed version.

DROP FUNCTION IF EXISTS public.update_purchase_with_effects(
  uuid, uuid, date, boolean, text, date, date, bigint, jsonb, date, uuid
);

CREATE FUNCTION public.update_purchase_with_effects(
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
  p_actor        uuid,
  p_set_effective_at boolean,
  p_effective_at     timestamptz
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
         -- Only when the caller says so. An edit to a supplier or a price must
         -- leave a recorded arrival time -- or a historical unknown -- exactly
         -- as it was; an explicit NULL erases a time known to be wrong.
         effective_at = CASE WHEN p_set_effective_at THEN p_effective_at
                             ELSE effective_at END,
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
  'Edit a purchase in one transaction: un-land its old lines, drop any payment '
  'movement, replace the lines, update the header (the recorded arrival time '
  'included, when the caller asks for it), re-land the new lines and re-post '
  'the payment. Whether stock moves is decided from the locked status, not '
  'from one the caller read earlier. Runs as the caller, so RLS applies.';

GRANT EXECUTE ON FUNCTION public.update_purchase_with_effects(
  uuid, uuid, date, boolean, text, date, date, bigint, jsonb, date, uuid,
  boolean, timestamptz
) TO authenticated;
