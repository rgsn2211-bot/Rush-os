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
