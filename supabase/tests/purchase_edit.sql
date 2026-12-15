-- Atomicity, stock effects and RLS for update_purchase_with_effects (B3-3 / B0).
--
-- Run with:  scripts/dev-db.sh test
--
-- An approved three-line edit was seventeen separate writes in a forced order:
-- the old stock off, the payment deleted, the lines replaced, the header
-- updated, the new stock on, the payment re-posted. Case 6 is the one that
-- matters most — a failure in the middle now leaves NOTHING changed, where
-- before it left the goods on the shelf with the books saying they were gone
-- and the purchase marked paid with nothing debited.
--
-- Everything here used to be asserted against the in-memory stub. It cannot be
-- any more: the stub's `rpc` is a recorder, not an implementation, so the
-- service tests assert what is ASKED FOR and this file asserts what HAPPENS.
--
-- Shares one database with the other files, so it cleans up after itself.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner   uuid := '22222222-2222-2222-2222-222222222222';
  v_worker  uuid := '11111111-1111-1111-1111-111111111111';
  v_item    uuid;
  v_item2   uuid;
  v_pur     uuid;
  v_qty     numeric;
  v_value   bigint;
  v_last    numeric;
  v_total   bigint;
  v_paid    boolean;
  v_method  text;
  v_paidon  date;
  v_bought  date;
  v_n       int;
  v_ok      boolean := false;
  v_kinds   text[];
  v_dates   date[];
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_worker, 'worker@example.test'), (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;

  -- Act as the owner for the rest of this block. `purchases` carries a guard
  -- trigger that refuses payment-field changes unless `is_owner()`, and
  -- is_owner() reads auth.uid() — so without this the function is refused even
  -- at superuser, which is the trigger doing its job.
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- Milk: 1 case = 12 L = 12 000 ml base.
  INSERT INTO inventory_items
    (name, base_unit, stock_unit, base_per_stock, purchase_unit,
     units_per_purchase, stock_base_qty, stock_value_fils, created_by)
  VALUES ('Test Milk', 'ml', 'L', 1000, 'case', 12, 0, 0, v_owner)
  RETURNING id INTO v_item;

  -- ---- 1. an approved edit replaces stock, lines, header and payment -------
  -- 2 cases @ 500 = 24 000 ml worth 1000 fils, paid from the register.
  INSERT INTO purchases
    (purchased_on, is_paid, paid_method, paid_on, total_fils, status, created_by,
     received_on)
  VALUES ('2026-07-05', true, 'cash', '2026-07-05', 1000, 'approved', v_owner,
          '2026-07-05')
  RETURNING id INTO v_pur;
  INSERT INTO purchase_items
    (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
     line_total_fils)
  VALUES (v_pur, v_item, 2, 24000, 500, 1000);
  PERFORM public.apply_stock_delta(v_item, 24000, 1000, 'purchase', v_pur,
                                   '2026-07-05', 500, NULL, true);
  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
     source_type, source_id, created_by)
  VALUES ('out', 'Purchase payment', 1000, 'Cash', '2026-07-05', false,
          'register', 'purchase_payment', v_pur, v_owner);

  -- Corrected to 3 cases @ 600 = 36 000 ml worth 1800 fils.
  PERFORM public.update_purchase_with_effects(
    v_pur, NULL, '2026-07-05', true, 'cash', '2026-07-05', NULL, 1800,
    jsonb_build_array(jsonb_build_object(
      'inventory_item_id', v_item, 'purchase_qty', 3, 'base_qty', 36000,
      'unit_cost_fils', 600, 'line_total_fils', 1800, 'expiry_date', NULL)),
    '2026-07-20', v_owner, false, NULL);

  SELECT stock_base_qty, stock_value_fils, last_unit_cost_fils
    INTO v_qty, v_value, v_last FROM inventory_items WHERE id = v_item;
  IF v_qty IS DISTINCT FROM 36000 OR v_value IS DISTINCT FROM 1800 THEN
    RAISE EXCEPTION 'after the edit stock is % / % (expected 36000 / 1800)',
      v_qty, v_value;
  END IF;
  -- Refreshed from the clean position the replacement left, per landStock.
  IF round(v_last, 6) IS DISTINCT FROM round(1800::numeric / 36000, 6) THEN
    RAISE EXCEPTION 'last_unit_cost_fils is % (expected 0.05)', v_last;
  END IF;

  SELECT count(*) INTO v_n FROM purchase_items WHERE purchase_id = v_pur;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'the edit left % line(s), not 1', v_n;
  END IF;
  SELECT total_fils INTO v_total FROM purchases WHERE id = v_pur;
  SELECT count(*), coalesce(sum(amount_fils), 0) INTO v_n, v_value
    FROM cash_movements
   WHERE source_type = 'purchase_payment' AND source_id = v_pur;
  IF v_total IS DISTINCT FROM 1800 OR v_n IS DISTINCT FROM 1 OR v_value IS DISTINCT FROM 1800 THEN
    RAISE EXCEPTION
      'header % with % payment(s) totalling % (expected 1800 / 1 / 1800)',
      v_total, v_n, v_value;
  END IF;
  RAISE NOTICE
    'ok  an approved edit replaces stock, lines, header and the payment';

  -- ---- 2. the cost history records a reversal AND a replacement ------------
  SELECT array_agg(source_type ORDER BY seq), array_agg(occurred_on ORDER BY seq)
    INTO v_kinds, v_dates
    FROM inventory_cost_history WHERE inventory_item_id = v_item;
  IF v_kinds IS DISTINCT FROM ARRAY['purchase', 'purchase_reverse', 'purchase'] THEN
    RAISE EXCEPTION 'cost history reads % (expected purchase / reverse / purchase)',
      v_kinds::text;
  END IF;
  -- The pair shares one date, so the position between them is never read as
  -- somewhere the item actually sat for a day. Real Postgres is what makes this
  -- meaningful: both rows are written in ONE transaction, so `now()` is
  -- identical for them and only `seq` can order them.
  IF v_dates[2] IS DISTINCT FROM v_dates[3] OR v_dates[2] IS DISTINCT FROM DATE '2026-07-20' THEN
    RAISE EXCEPTION 'the reversal/replacement pair is dated % and %',
      v_dates[2], v_dates[3];
  END IF;
  -- And the chain reconciles: every row's position is the one before it plus
  -- its own delta, and the last one is the item.
  PERFORM 1 FROM (
    SELECT qty_after,
           sum(qty_delta) OVER (ORDER BY seq) AS running
      FROM inventory_cost_history WHERE inventory_item_id = v_item
  ) t WHERE qty_after IS DISTINCT FROM running;
  IF FOUND THEN
    RAISE EXCEPTION 'the cost-history chain does not reconcile';
  END IF;
  RAISE NOTICE 'ok  the edit appends a reversal and a replacement, on one date';

  -- ---- 3. re-landing from a NEGATIVE position keeps the correction exact ---
  -- Everything sold since, so the item sits at 0 when the owner notices the
  -- cost was wrong. Reversing to -36 000 / -1800 and re-landing +36 000 / +2160
  -- must leave exactly the 360 fils that was under-recorded — under the old
  -- Math.max(0, ...) clamp the 1800 vanished instead.
  UPDATE inventory_items SET stock_base_qty = 0, stock_value_fils = 0
   WHERE id = v_item;

  PERFORM public.update_purchase_with_effects(
    v_pur, NULL, '2026-07-05', true, 'cash', '2026-07-05', NULL, 2160,
    jsonb_build_array(jsonb_build_object(
      'inventory_item_id', v_item, 'purchase_qty', 3, 'base_qty', 36000,
      'unit_cost_fils', 720, 'line_total_fils', 2160, 'expiry_date', NULL)),
    '2026-07-21', v_owner, false, NULL);

  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_value
    FROM inventory_items WHERE id = v_item;
  IF v_qty IS DISTINCT FROM 0 OR v_value IS DISTINCT FROM 360 THEN
    RAISE EXCEPTION
      're-landing from zero left % / % (expected 0 / 360)', v_qty, v_value;
  END IF;
  RAISE NOTICE 'ok  re-landing from a sold-out position records only the correction';

  -- ---- 4. switching to unpaid removes the payment --------------------------
  PERFORM public.update_purchase_with_effects(
    v_pur, NULL, '2026-07-05', false, NULL, NULL, '2026-08-01', 2160,
    jsonb_build_array(jsonb_build_object(
      'inventory_item_id', v_item, 'purchase_qty', 3, 'base_qty', 36000,
      'unit_cost_fils', 720, 'line_total_fils', 2160, 'expiry_date', NULL)),
    '2026-07-22', v_owner, false, NULL);

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'purchase_payment' AND source_id = v_pur;
  SELECT is_paid, paid_method, paid_on, due_date
    INTO v_paid, v_method, v_paidon, v_bought
    FROM purchases WHERE id = v_pur;
  IF v_n IS DISTINCT FROM 0 OR v_paid OR v_method IS NOT NULL OR v_paidon IS NOT NULL THEN
    RAISE EXCEPTION
      'unpaid edit left % payment(s), is_paid %, method %, paid_on %',
      v_n, v_paid, v_method, v_paidon;
  END IF;
  IF v_bought IS DISTINCT FROM DATE '2026-08-01' THEN
    RAISE EXCEPTION 'due date is % (expected 2026-08-01)', v_bought;
  END IF;
  RAISE NOTICE 'ok  switching to unpaid removes the payment and keeps the due date';

  -- ---- 5. "paid" on an unreviewed purchase still debits the account --------
  -- The lost payable: is_paid = true with no movement is unrecoverable, because
  -- getPayables lists only unpaid purchases, so it never surfaces again.
  INSERT INTO purchases
    (purchased_on, is_paid, total_fils, status, created_by)
  VALUES ('2026-08-16', false, 1000, 'needs_review', v_owner)
  RETURNING id INTO v_item2;  -- reusing the uuid variable for the purchase id

  PERFORM public.update_purchase_with_effects(
    v_item2, NULL, '2026-08-16', true, 'bank', '2026-11-09', NULL, 1000,
    jsonb_build_array(jsonb_build_object(
      'inventory_item_id', v_item, 'purchase_qty', 2, 'base_qty', 24000,
      'unit_cost_fils', 500, 'line_total_fils', 1000, 'expiry_date', NULL)),
    '2026-11-09', v_owner, false, NULL);

  SELECT count(*) INTO v_n FROM cash_movements
   WHERE source_type = 'purchase_payment' AND source_id = v_item2
     AND account = 'bank' AND amount_fils = 1000
     -- Dated when the money moved, not when the goods arrived. Backdating this
     -- is what put 865.000 BHD of November payments into August periods.
     AND occurred_on = DATE '2026-11-09';
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'the unreviewed paid purchase posted % bank debit(s)', v_n;
  END IF;
  SELECT purchased_on, paid_on INTO v_bought, v_paidon
    FROM purchases WHERE id = v_item2;
  IF v_bought IS DISTINCT FROM DATE '2026-08-16' OR v_paidon IS DISTINCT FROM DATE '2026-11-09' THEN
    RAISE EXCEPTION 'purchased_on % / paid_on % (expected 08-16 / 11-09)',
      v_bought, v_paidon;
  END IF;
  -- A purchase awaiting review has not landed, so the edit must not move stock.
  SELECT count(*) INTO v_n FROM inventory_cost_history
   WHERE source_id = v_item2;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'an unreviewed purchase moved stock (% history row(s))', v_n;
  END IF;
  RAISE NOTICE
    'ok  a purchase marked paid before review debits the bank and moves no stock';

  -- ---- 6. a failure part-way leaves NOTHING changed -----------------------
  -- An unknown inventory item in the replacement lines: the FK fails at the
  -- insert, AFTER the reversal, the payment delete and the line delete. All of
  -- it has to roll back.
  --
  -- The same sequence run as separate statements — the service's old path —
  -- was measured leaving: stock 0 / value 0 (24 000 ml of milk on the shelf
  -- that the books say is gone), the purchase with NO line items at all, and
  -- is_paid = true with total 1000 and no payment movement, so permanently
  -- paid, never debited, and gone from getPayables for good.
  SELECT stock_base_qty, stock_value_fils INTO v_qty, v_value
    FROM inventory_items WHERE id = v_item;
  BEGIN
    PERFORM public.update_purchase_with_effects(
      v_pur, NULL, '2026-07-05', false, NULL, NULL, NULL, 999,
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', '00000000-0000-0000-0000-000000000009',
        'purchase_qty', 1, 'base_qty', 1, 'unit_cost_fils', 1,
        'line_total_fils', 999, 'expiry_date', NULL)),
      '2026-07-23', v_owner, false, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an edit naming an unknown item was accepted';
  END IF;

  SELECT stock_base_qty, stock_value_fils INTO v_total, v_n
    FROM inventory_items WHERE id = v_item;
  IF v_total IS DISTINCT FROM v_qty OR v_n IS DISTINCT FROM v_value THEN
    RAISE EXCEPTION
      'a failed edit changed stock: % / % became % / %', v_qty, v_value,
      v_total, v_n;
  END IF;
  SELECT count(*) INTO v_n FROM purchase_items WHERE purchase_id = v_pur;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'a failed edit left % line(s), not the original 1', v_n;
  END IF;
  SELECT total_fils INTO v_total FROM purchases WHERE id = v_pur;
  IF v_total IS DISTINCT FROM 2160 THEN
    RAISE EXCEPTION 'a failed edit changed the header total to %', v_total;
  END IF;
  SELECT count(*) INTO v_n FROM inventory_cost_history
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-07-23';
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a failed edit left % cost-history row(s) behind', v_n;
  END IF;
  RAISE NOTICE 'ok  a failure part-way through an edit leaves nothing changed';

  -- ---- 7. a voided purchase is refused ------------------------------------
  v_ok := false;
  UPDATE purchases SET status = 'voided' WHERE id = v_item2;
  BEGIN
    PERFORM public.update_purchase_with_effects(
      v_item2, NULL, '2026-08-16', false, NULL, NULL, NULL, 1,
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', v_item, 'purchase_qty', 1, 'base_qty', 1,
        'unit_cost_fils', 1, 'line_total_fils', 1, 'expiry_date', NULL)),
      '2026-11-10', v_owner, false, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a voided purchase was edited';
  END IF;
  RAISE NOTICE 'ok  a voided purchase cannot be edited';

  -- ---- 8. an empty line set is refused ------------------------------------
  v_ok := false;
  BEGIN
    PERFORM public.update_purchase_with_effects(
      v_pur, NULL, '2026-07-05', false, NULL, NULL, NULL, 0,
      '[]'::jsonb, '2026-07-24', v_owner, false, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a purchase was edited down to no lines at all';
  END IF;
  RAISE NOTICE 'ok  an edit cannot leave a purchase with no lines';

  -- ---- 9. "paid" with no method is refused --------------------------------
  v_ok := false;
  BEGIN
    PERFORM public.update_purchase_with_effects(
      v_pur, NULL, '2026-07-05', true, NULL, NULL, NULL, 2160,
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', v_item, 'purchase_qty', 3, 'base_qty', 36000,
        'unit_cost_fils', 720, 'line_total_fils', 2160, 'expiry_date', NULL)),
      '2026-07-25', v_owner, false, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a purchase was marked paid with no method and no movement';
  END IF;
  RAISE NOTICE 'ok  paid with no method is refused, in the database too';
END $$;

-- ---- 10. a worker can neither edit a purchase nor move stock directly ------
-- Read the ids as the owner first: a SELECT inside a worker session is itself
-- filtered by RLS, and an INSERT ... SELECT that returns no rows succeeds while
-- inserting nothing, which would read as a passing test.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_item   uuid;
  v_pur    uuid;
  v_ok     boolean := false;
  v_qty0   numeric;
  v_qty1   numeric;
  v_hist0  int;
  v_hist1  int;
BEGIN
  SELECT id INTO v_item FROM inventory_items WHERE name = 'Test Milk';
  SELECT id INTO v_pur FROM purchases WHERE purchased_on = DATE '2026-07-05';
  SELECT stock_base_qty INTO v_qty0 FROM inventory_items WHERE id = v_item;
  SELECT count(*) INTO v_hist0 FROM inventory_cost_history
   WHERE inventory_item_id = v_item;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  BEGIN
    PERFORM public.update_purchase_with_effects(
      v_pur, NULL, '2026-07-05', true, 'cash', '2026-07-05', NULL, 9999,
      jsonb_build_array(jsonb_build_object(
        'inventory_item_id', v_item, 'purchase_qty', 3, 'base_qty', 36000,
        'unit_cost_fils', 720, 'line_total_fils', 9999, 'expiry_date', NULL)),
      '2026-07-26', v_worker, false, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  -- And the internal helper moves nothing for them either. Note what is NOT
  -- asserted here: that the call is refused. The migration revokes EXECUTE
  -- from PUBLIC to mark the function internal, but on Supabase that is close
  -- to symbolic — the project grants EXECUTE on every new function in `public`
  -- to anon, authenticated and service_role by default privilege, so the
  -- revoke strips only the implicit grant and a logged-in user can still call
  -- it. supabase/dev-shim.sql reproduces those grants so this cluster answers
  -- the way production does.
  --
  -- RLS is therefore the control, and it is what gets asserted: with no worker
  -- policy on inventory_items, apply_stock_delta's locked SELECT returns no
  -- row, v_qty_before is null, and it returns having written nothing. Whether
  -- it raises or returns quietly is not the point; that the shelf and the
  -- ledger are untouched is.
  BEGIN
    PERFORM public.apply_stock_delta(v_item, 1, 1, 'purchase', NULL,
                                     '2026-07-26', NULL, NULL, false);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  EXECUTE 'set local role none';

  SELECT stock_base_qty INTO v_qty1 FROM inventory_items WHERE id = v_item;
  SELECT count(*) INTO v_hist1 FROM inventory_cost_history
   WHERE inventory_item_id = v_item;

  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker edited a purchase''s payment fields';
  END IF;
  IF v_qty1 <> v_qty0 THEN
    RAISE EXCEPTION 'a worker moved stock through apply_stock_delta: % -> %',
      v_qty0, v_qty1;
  END IF;
  IF v_hist1 <> v_hist0 THEN
    RAISE EXCEPTION
      'a worker wrote a cost-history row through apply_stock_delta: % -> %',
      v_hist0, v_hist1;
  END IF;
  RAISE NOTICE 'ok  a worker can neither edit a purchase nor move stock directly';
END $$;

-- Leave the shared ledger as it was found.
DELETE FROM cash_movements WHERE source_type = 'purchase_payment';
DELETE FROM inventory_cost_history
 WHERE inventory_item_id IN (SELECT id FROM inventory_items WHERE name = 'Test Milk');
DELETE FROM purchase_items
 WHERE purchase_id IN (SELECT id FROM purchases WHERE created_by
   = '22222222-2222-2222-2222-222222222222');
DELETE FROM purchases
 WHERE created_by = '22222222-2222-2222-2222-222222222222';
DELETE FROM inventory_items WHERE name = 'Test Milk';

\echo 'purchase_edit.sql: all cases passed'
