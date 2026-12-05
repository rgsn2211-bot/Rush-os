-- Composition, reversal and atomicity for cost restatements (B3-2 / B0).
--
-- Run with:  scripts/dev-db.sh test
--
-- The requirement this file exists for: multiple restatements and reversals
-- must compose without losing the original cost history or corrupting
-- overlapping periods. Case 4 is the one that matters — three overlapping
-- corrections, the MIDDLE one reversed, and the surviving costs re-derived
-- rather than restored from a stale snapshot.
--
-- Shares one database with the other files, so it cleans up after itself.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_item   uuid;
  v_item2  uuid;
  v_r1     uuid;
  v_r2     uuid;
  v_r3     uuid;
  v_sum    bigint;
  v_orig   bigint;
  v_n      int;
  v_rid    uuid;
  v_method text;
  v_cost   numeric;
  v_ok     boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_worker, 'worker@example.test'), (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);

  -- The Condensed Milk shape: a wrong average, 9.892 fils/ml against the
  -- owner's own 2.972 estimate.
  INSERT INTO inventory_items
    (name, base_unit, stock_unit, base_per_stock, purchase_unit,
     units_per_purchase, stock_base_qty, stock_value_fils, default_cost_fils,
     costing_method, created_by)
  VALUES ('Restate Milk', 'ml', 'can', 395, 'can', 1, 1000, 9892, 9.892,
          'weighted_average', v_owner)
  RETURNING id INTO v_item;

  -- A second item that must never be touched by any of this.
  INSERT INTO inventory_items
    (name, base_unit, stock_unit, base_per_stock, purchase_unit,
     units_per_purchase, stock_base_qty, stock_value_fils, created_by)
  VALUES ('Untouched Item', 'g', 'kg', 1000, 'bag', 1, 100, 500, v_owner)
  RETURNING id INTO v_item2;

  -- Consumption across three months, at 10 fils/ml: 100 ml a month, plus a
  -- waste row and a count OVERAGE (negative, stock found) to prove the sign
  -- survives restating.
  INSERT INTO inventory_usage
    (occurred_on, source_type, source_id, inventory_item_id, qty_base,
     cogs_fils, usage_class)
  VALUES
    ('2026-07-10', 'pos_import', gen_random_uuid(), v_item,  100, 1000, 'sold'),
    ('2026-08-10', 'pos_import', gen_random_uuid(), v_item,  100, 1000, 'sold'),
    ('2026-09-10', 'pos_import', gen_random_uuid(), v_item,  100, 1000, 'sold'),
    ('2026-08-20', 'waste',      gen_random_uuid(), v_item,   10,  100, 'wasted'),
    ('2026-08-25', 'count',      gen_random_uuid(), v_item,  -20, -200, 'overage'),
    ('2026-08-10', 'pos_import', gen_random_uuid(), v_item2,  50,  250, 'sold');

  -- ---- 1. apply: the period is re-costed, the original preserved ----------
  -- July only, at 3 fils/ml instead of 10.
  v_r1 := public.apply_cost_restatement(
    v_item, 'weighted_average', 'fixed', 10, 3,
    '2026-07-01', '2026-07-31', 'July at the owner''s own estimate', false,
    v_owner);

  SELECT restated_cogs_fils, original_cogs_fils, restatement_id
    INTO v_sum, v_orig, v_rid
    FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-07-10';
  IF v_sum IS DISTINCT FROM 300 OR v_orig IS DISTINCT FROM 1000 OR v_rid IS DISTINCT FROM v_r1 THEN
    RAISE EXCEPTION
      'July restated to % (expected 300), original % (expected 1000), owner %',
      v_sum, v_orig, v_rid;
  END IF;
  -- And nothing outside the period moved.
  SELECT count(*) INTO v_n FROM inventory_usage
   WHERE inventory_item_id = v_item AND restatement_id IS NOT NULL;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'July''s restatement touched % rows, not 1', v_n;
  END IF;
  SELECT count(*) INTO v_n FROM inventory_usage
   WHERE inventory_item_id = v_item2 AND restatement_id IS NOT NULL;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'another item''s consumption was restated';
  END IF;
  RAISE NOTICE 'ok  a restatement re-costs its own period and preserves the original';

  -- ---- 2. a count OVERAGE stays negative ---------------------------------
  v_r2 := public.apply_cost_restatement(
    v_item, 'weighted_average', 'fixed', 10, 3,
    '2026-08-01', '2026-08-31', 'August', false, v_owner);

  SELECT restated_cogs_fils INTO v_sum FROM inventory_usage
   WHERE inventory_item_id = v_item AND source_type = 'count';
  IF v_sum IS DISTINCT FROM -60 THEN
    RAISE EXCEPTION 'the overage restated to % (expected -60)', v_sum;
  END IF;
  -- Waste restated too: it is consumption, and it feeds net profit.
  SELECT restated_cogs_fils INTO v_sum FROM inventory_usage
   WHERE inventory_item_id = v_item AND source_type = 'waste';
  IF v_sum IS DISTINCT FROM 30 THEN
    RAISE EXCEPTION 'the waste row restated to % (expected 30)', v_sum;
  END IF;
  RAISE NOTICE 'ok  stock found stays a credit, and waste is restated with the rest';

  -- ---- 3. a row written LATER into a restated period picks up the rule ----
  -- POS imports routinely arrive days behind. Without the trigger this row
  -- would sit un-restated inside a period the owner believes is corrected.
  INSERT INTO inventory_usage
    (occurred_on, source_type, source_id, inventory_item_id, qty_base,
     cogs_fils, usage_class)
  VALUES ('2026-08-15', 'pos_import', gen_random_uuid(), v_item, 40, 400, 'sold');

  SELECT restated_cogs_fils, original_cogs_fils, restatement_id
    INTO v_sum, v_orig, v_rid
    FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-08-15';
  IF v_sum IS DISTINCT FROM 120 OR v_orig IS DISTINCT FROM 400 OR v_rid IS DISTINCT FROM v_r2 THEN
    RAISE EXCEPTION
      'a late import restated to %, original %, owner % (expected 120/400/r2)',
      v_sum, v_orig, v_rid;
  END IF;
  RAISE NOTICE 'ok  consumption imported after the fact is restated too';

  -- ---- 4. three overlapping restatements, the MIDDLE one reversed ---------
  -- r3 covers August AND September at 5 fils/ml, so it supersedes r2 over
  -- August by being later.
  v_r3 := public.apply_cost_restatement(
    v_item, 'fixed', 'fixed', 3, 5,
    '2026-08-01', '2026-09-30', 'Aug-Sep revised again', false, v_owner);

  SELECT restated_cogs_fils, restatement_id INTO v_sum, v_rid
    FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-08-10'
     AND source_type = 'pos_import';
  IF v_sum IS DISTINCT FROM 500 OR v_rid IS DISTINCT FROM v_r3 THEN
    RAISE EXCEPTION
      'the later restatement did not win August: % owned by %', v_sum, v_rid;
  END IF;
  -- July is r1's and untouched by either.
  SELECT restated_cogs_fils, restatement_id INTO v_sum, v_rid
    FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-07-10';
  IF v_sum IS DISTINCT FROM 300 OR v_rid IS DISTINCT FROM v_r1 THEN
    RAISE EXCEPTION 'July moved when it should not have: % owned by %',
      v_sum, v_rid;
  END IF;

  -- Now reverse the MIDDLE one (r2, August at 3). August is owned by r3, so
  -- nothing should move at all — the proof that reversal re-derives from the
  -- rule rather than restoring whatever r2 had recorded.
  PERFORM public.reverse_cost_restatement(v_r2, v_owner);

  SELECT restated_cogs_fils, restatement_id INTO v_sum, v_rid
    FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-08-10'
     AND source_type = 'pos_import';
  IF v_sum IS DISTINCT FROM 500 OR v_rid IS DISTINCT FROM v_r3 THEN
    RAISE EXCEPTION
      'reversing the middle restatement disturbed August: % owned by %',
      v_sum, v_rid;
  END IF;
  RAISE NOTICE
    'ok  reversing a superseded restatement changes nothing, because the rule '
    'is re-derived';

  -- Reverse r3: August and September fall back — August to r2? No: r2 is
  -- reversed. So both fall back to their ORIGINAL cost, and July stays r1's.
  PERFORM public.reverse_cost_restatement(v_r3, v_owner);

  SELECT count(*) INTO v_n FROM inventory_usage
   WHERE inventory_item_id = v_item AND restatement_id IS NOT NULL;
  IF v_n IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'after reversing r2 and r3, % rows are still restated (expected only '
      'July''s 1)', v_n;
  END IF;
  -- And every reverted row reports exactly what it originally cost.
  SELECT count(*) INTO v_n FROM inventory_usage
   WHERE inventory_item_id = v_item
     AND restatement_id IS NULL
     AND original_cogs_fils IS NOT NULL
     AND original_cogs_fils IS DISTINCT FROM cogs_fils;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION
      '% reverted row(s) no longer match the cost they were recorded at', v_n;
  END IF;
  RAISE NOTICE 'ok  a full reversal lands back on the original cost, to the fil';

  -- ---- 5. the original cost is written ONCE -------------------------------
  -- July's row has now been through one restatement; restate it again and the
  -- original must still be the 1000 it actually cost, not the 300 r1 made of it.
  PERFORM public.apply_cost_restatement(
    v_item, 'fixed', 'fixed', 3, 7,
    '2026-07-01', '2026-07-31', 'July again', false, v_owner);

  SELECT original_cogs_fils, restated_cogs_fils INTO v_orig, v_sum
    FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-07-10';
  IF v_orig IS DISTINCT FROM 1000 OR v_sum IS DISTINCT FROM 700 THEN
    RAISE EXCEPTION
      'after a second restatement original is % (expected 1000) and restated '
      '% (expected 700)', v_orig, v_sum;
  END IF;
  -- The audit trail records what each pass changed, from what to what.
  SELECT count(*) INTO v_n FROM restatement_rows rr
    JOIN inventory_usage u ON u.id = rr.usage_id
   WHERE u.inventory_item_id = v_item AND u.occurred_on = DATE '2026-07-10';
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'July''s row has % audit entries, expected 2', v_n;
  END IF;
  RAISE NOTICE 'ok  the original cost survives any number of corrections';

  -- ---- 6. switching the item to fixed, and putting it back ---------------
  v_r2 := public.apply_cost_restatement(
    v_item, 'weighted_average', 'fixed', 10, 2.972,
    '2026-09-01', '2026-09-30', 'and fix it going forward', true, v_owner);

  SELECT costing_method, default_cost_fils INTO v_method, v_cost
    FROM inventory_items WHERE id = v_item;
  IF v_method IS DISTINCT FROM 'fixed' OR v_cost IS DISTINCT FROM 2.972 THEN
    RAISE EXCEPTION 'the item is % at % (expected fixed at 2.972)',
      v_method, v_cost;
  END IF;

  PERFORM public.reverse_cost_restatement(v_r2, v_owner);
  SELECT costing_method, default_cost_fils INTO v_method, v_cost
    FROM inventory_items WHERE id = v_item;
  IF v_method IS DISTINCT FROM 'weighted_average' THEN
    RAISE EXCEPTION 'reversing left the item on % costing', v_method;
  END IF;
  RAISE NOTICE 'ok  forward costing follows the restatement, and its reversal';

  -- ---- 7. a fractional rate is not rounded away --------------------------
  -- 0.54 fils/ml for milk. Rounding the RATE to 1 would be an 85% error; only
  -- the line total is whole fils.
  PERFORM public.apply_cost_restatement(
    v_item, 'fixed', 'fixed', 10, 0.54,
    '2026-07-01', '2026-07-31', 'sub-fil rate', false, v_owner);
  SELECT restated_cogs_fils INTO v_sum FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-07-10';
  IF v_sum IS DISTINCT FROM 54 THEN
    RAISE EXCEPTION '100 ml at 0.54 fils restated to % (expected 54)', v_sum;
  END IF;
  RAISE NOTICE 'ok  a sub-fil rate survives — only the line total is whole fils';

  -- ---- 8. restating an empty period is refused ---------------------------
  BEGIN
    PERFORM public.apply_cost_restatement(
      v_item, 'fixed', 'fixed', 10, 3,
      '2026-12-01', '2026-12-31', NULL, false, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a restatement over a period with no consumption was stored';
  END IF;
  RAISE NOTICE 'ok  a restatement with nothing to restate is refused';

  -- ---- 9. reversing twice is refused ------------------------------------
  v_ok := false;
  BEGIN
    PERFORM public.reverse_cost_restatement(v_r3, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an already-reversed restatement was reversed again';
  END IF;
  RAISE NOTICE 'ok  a restatement cannot be reversed twice';

  -- ---- 9b. reversing releases rows the restatement never looped over ------
  -- A restatement applied, THEN a late import into its period (restated by the
  -- trigger, so it has no entry in `restatement_rows`), THEN that restatement
  -- reversed with nothing superseding it. Reversing from `restatement_rows`
  -- alone would leave this row carrying a restated cost from a restatement no
  -- longer in force — a corrected figure with nothing accounting for it.
  INSERT INTO inventory_usage
    (occurred_on, source_type, source_id, inventory_item_id, qty_base,
     cogs_fils, usage_class)
  VALUES ('2026-10-05', 'pos_import', gen_random_uuid(), v_item, 60, 600, 'sold');

  v_r2 := public.apply_cost_restatement(
    v_item, 'weighted_average', 'fixed', 10, 4,
    '2026-10-01', '2026-10-31', 'October', false, v_owner);

  -- The late one, arriving after the restatement was applied.
  INSERT INTO inventory_usage
    (occurred_on, source_type, source_id, inventory_item_id, qty_base,
     cogs_fils, usage_class)
  VALUES ('2026-10-20', 'pos_import', gen_random_uuid(), v_item, 25, 250, 'sold');

  SELECT restated_cogs_fils INTO v_sum FROM inventory_usage
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-10-20';
  IF v_sum IS DISTINCT FROM 100 THEN
    RAISE EXCEPTION 'the late October row restated to % (expected 100)', v_sum;
  END IF;
  SELECT count(*) INTO v_n FROM restatement_rows rr
    JOIN inventory_usage u ON u.id = rr.usage_id
   WHERE rr.restatement_id = v_r2 AND u.occurred_on = DATE '2026-10-20';
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION
      'the late row has an audit entry, so this case proves nothing';
  END IF;

  PERFORM public.reverse_cost_restatement(v_r2, v_owner);

  SELECT count(*) INTO v_n FROM inventory_usage
   WHERE inventory_item_id = v_item
     AND occurred_on BETWEEN DATE '2026-10-01' AND DATE '2026-10-31'
     AND restatement_id IS NOT NULL;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION
      'after reversing October, % row(s) are still restated', v_n;
  END IF;
  RAISE NOTICE
    'ok  reversing releases every row in its period, not only the ones it '
    'looped over';

  -- ---- 10. inventory valuation is untouched throughout -------------------
  -- A restatement moves the P&L, never the balance sheet.
  SELECT stock_base_qty, stock_value_fils INTO v_cost, v_sum
    FROM inventory_items WHERE id = v_item;
  IF v_cost IS DISTINCT FROM 1000 OR v_sum IS DISTINCT FROM 9892 THEN
    RAISE EXCEPTION
      'restating changed stock to % / % (expected 1000 / 9892)', v_cost, v_sum;
  END IF;
  RAISE NOTICE 'ok  stock quantity and value are exactly as they were';
END $$;

-- ---- 11. a failure part-way leaves no restatement at all -------------------
-- Run as its own statement so the rollback is visible from outside.
DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_item  uuid;
  v_before int;
  v_after  int;
  v_ok    boolean := false;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', v_owner::text, true);
  SELECT id INTO v_item FROM inventory_items WHERE name = 'Restate Milk';
  SELECT count(*) INTO v_before FROM cost_restatements
   WHERE inventory_item_id = v_item;

  BEGIN
    -- A negative rate: the CHECK on new_rate_fils fails at the insert, so the
    -- restatement row never exists. Belt and braces — the service refuses it
    -- first, and so does the column.
    PERFORM public.apply_cost_restatement(
      v_item, 'fixed', 'fixed', 10, -5,
      '2026-07-01', '2026-07-31', NULL, false, v_owner);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  SELECT count(*) INTO v_after FROM cost_restatements
   WHERE inventory_item_id = v_item;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a negative rate was accepted';
  END IF;
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION
      'a failed restatement left % row(s) behind', v_after - v_before;
  END IF;
  RAISE NOTICE 'ok  a failed restatement leaves nothing behind';
END $$;

-- ---- 12. RLS: the POS manager and the worker ------------------------------
-- Read ids as the owner first: a SELECT inside a restricted session is itself
-- filtered, and a query returning no rows would read as a passing test.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_item   uuid;
  v_n      int;
  v_ok     boolean := false;
  v_ok2    boolean := false;
BEGIN
  SELECT id INTO v_item FROM inventory_items WHERE name = 'Restate Milk';

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';
  SELECT count(*) INTO v_n FROM cost_restatements;
  BEGIN
    PERFORM public.apply_cost_restatement(
      v_item, 'fixed', 'fixed', 10, 1,
      '2026-07-01', '2026-07-31', NULL, false, v_worker);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  BEGIN
    PERFORM public.recompute_usage_restatement(
      (SELECT id FROM inventory_usage LIMIT 1));
  EXCEPTION WHEN OTHERS THEN
    v_ok2 := true;
  END;
  EXECUTE 'set local role none';

  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a worker could read % restatement(s)', v_n;
  END IF;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker applied a cost restatement';
  END IF;
  IF NOT v_ok2 THEN
    RAISE EXCEPTION 'a worker called recompute_usage_restatement directly';
  END IF;
  RAISE NOTICE 'ok  a worker can neither read nor apply a restatement';
END $$;

-- Leave the shared database as it was found.
DELETE FROM inventory_usage
 WHERE inventory_item_id IN (
   SELECT id FROM inventory_items
    WHERE name IN ('Restate Milk', 'Untouched Item'));
DELETE FROM cost_restatements
 WHERE inventory_item_id IN (
   SELECT id FROM inventory_items
    WHERE name IN ('Restate Milk', 'Untouched Item'));
DELETE FROM inventory_items WHERE name IN ('Restate Milk', 'Untouched Item');

\echo 'cost_restatement.sql: all cases passed'
