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
