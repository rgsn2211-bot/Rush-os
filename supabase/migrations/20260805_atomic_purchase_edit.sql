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

-- Postgres grants EXECUTE to PUBLIC on a new function; this revoke marks
-- apply_stock_delta internal, so nothing but the entry points above is meant to
-- reach it.
--
-- Two notes for anyone reading this as a security boundary, because the
-- original comment here overstated it on both counts:
--
--   * On Supabase the revoke is close to symbolic. `ALTER DEFAULT PRIVILEGES IN
--     SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated,
--     service_role` is set on the project, so this function was handed explicit
--     grants to those three roles at creation and revoking PUBLIC leaves them.
--   * RLS, not this line, is what actually stops a worker. `inventory_items`
--     and `inventory_cost_history` each carry owner/pos_manager policies with
--     USING AND WITH CHECK and NO worker policy, so called by a worker the
--     locked SELECT returns no row, `v_qty_before` is null, and the function
--     returns having changed nothing. Proven in
--     supabase/tests/function_privileges.sql.
--
-- Do not add a GRANT here: this migration is already applied in production, so
-- an edit to it never runs. The dev cluster gets the same privileges from
-- supabase/dev-shim.sql instead.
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
