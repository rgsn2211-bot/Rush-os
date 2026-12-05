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

