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
