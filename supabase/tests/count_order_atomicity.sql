-- ============================================================================
-- The ordering answers commit WITH the count, and the count-scoped guard works
--
-- Run with:  scripts/dev-db.sh test
--
-- Three properties of migration 20260820, none of which a TypeScript stub can
-- demonstrate because each one is about a real transaction:
--
--   1. `apply_count_approval` stores the owner's delivery-ordering answers in
--      the same transaction as the figures they produced. If the transaction
--      rolls back, no answer survives -- so an approved count can never depend
--      on an answer that exists nowhere.
--   2. `check_count_order_guard` refuses a plan whose COUNT-scoped inputs moved:
--      the count's own effective_at, and the saved answers. Neither touches a
--      single stock figure, so no item-keyed guard term can notice them.
--   3. `p_set_effective_at` keeps "leave the time alone" distinguishable from
--      "erase it", so correcting a note cannot hand a historical count the
--      moment it was corrected.
--
-- Namespaced bb.. so nothing here depends on another file's rows.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

CREATE OR REPLACE FUNCTION ok(p_pass boolean, p_what text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_pass THEN RAISE NOTICE 'ok  %', p_what;
  ELSE RAISE EXCEPTION 'FAIL  %', p_what; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('bb000000-0000-4000-8000-00000000000a'::uuid, 'coa-owner@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
  WHERE id = 'bb000000-0000-4000-8000-00000000000a'::uuid;

CREATE OR REPLACE FUNCTION bb_reset() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM inventory_usage
   WHERE source_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_cost_history
   WHERE inventory_item_id = 'bb100000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_count_items
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_counts
   WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM purchases
   WHERE id = 'bb400000-0000-4000-8000-000000000001'::uuid;
  DELETE FROM inventory_items
   WHERE id = 'bb100000-0000-4000-8000-000000000001'::uuid;

  INSERT INTO inventory_items (
    id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
    units_per_purchase, stock_base_qty, stock_value_fils, last_unit_cost_fils,
    status, created_by
  ) VALUES (
    'bb100000-0000-4000-8000-000000000001'::uuid, 'Guard Milk', 'ml', 'L', 1000,
    'case', 12, 10000, 5000, 500, 'approved',
    'bb000000-0000-4000-8000-00000000000a'::uuid
  );

  INSERT INTO purchases (id, purchased_on, status, total_fils, created_by)
  VALUES ('bb400000-0000-4000-8000-000000000001'::uuid, '2026-12-04',
          'approved', 6000, 'bb000000-0000-4000-8000-00000000000a'::uuid);

  INSERT INTO inventory_counts (id, status, effective_on, effective_at, created_by)
  VALUES ('bb300000-0000-4000-8000-000000000001'::uuid, 'needs_review',
          '2026-12-04', '2026-12-04T19:00:00Z',
          'bb000000-0000-4000-8000-00000000000a'::uuid);

  INSERT INTO inventory_count_items (
    id, count_id, inventory_item_id, expected_base_qty, counted_base_qty,
    variance_base_qty, value_fils
  ) VALUES (
    'bb500000-0000-4000-8000-000000000001'::uuid,
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb100000-0000-4000-8000-000000000001'::uuid, 10000, 9000, -1000, 0
  );
END $$;

-- A one-line plan: 1 L short, 500 fils of it.
CREATE OR REPLACE FUNCTION bb_plan() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'line_id', 'bb500000-0000-4000-8000-000000000001',
    'inventory_item_id', 'bb100000-0000-4000-8000-000000000001',
    'value_fils', -500, 'writes_stock', true,
    'qty_delta', -1000, 'value_delta', -500, 'unit_cost_fils', 0.5,
    'occurred_on', '2026-12-04', 'qty_before', 10000, 'value_before', 5000,
    'usage', jsonb_build_object('qty_base', 1000, 'cogs_fils', 500,
                                'usage_class', 'shrinkage')));
$$;

-- The guard as the service would build it for this fixture.
CREATE OR REPLACE FUNCTION bb_guard() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'max_seq', coalesce((SELECT max(seq) FROM inventory_cost_history
                          WHERE inventory_item_id
                                = 'bb100000-0000-4000-8000-000000000001'::uuid), 0),
    'pending_purchases', '[]'::jsonb,
    'pending_waste', '[]'::jsonb,
    'receipt_dates', '[]'::jsonb,
    'count_effective_at',
      coalesce((SELECT (extract(epoch from effective_at) * 1000)::bigint::text
                  FROM inventory_counts
                 WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid), '-'),
    'receipt_order',
      coalesce((SELECT jsonb_agg(purchase_id::text || ':' ||
                                 CASE WHEN arrived_after THEN '1' ELSE '0' END)
                  FROM count_receipt_order
                 WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid),
               '[]'::jsonb));
$$;

CREATE OR REPLACE FUNCTION bb_order(p_after boolean) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'purchase_id', 'bb400000-0000-4000-8000-000000000001',
    'arrived_after', p_after));
$$;

-- ---------------------------------------------------------------------------
-- 1. The answers land with the figures.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty numeric; v_rows int; v_after boolean;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  PERFORM public.apply_count_approval(
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb000000-0000-4000-8000-00000000000a'::uuid,
    bb_plan(), bb_guard(), 'needs_review', 'approved', bb_order(true));

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'bb100000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v_rows FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  SELECT arrived_after INTO v_after FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_qty = 9000, 'the shelf moved by the plan (' || v_qty || ')');
  PERFORM ok(v_rows = 1 AND v_after,
    'and the ordering answer was stored with it');
END $t$;

-- ---------------------------------------------------------------------------
-- 2. A failed approval leaves NO answer behind.
--
--    This is the whole reason the write moved inside the function. Before, the
--    service wrote the answers after the applier returned: the stock could
--    commit and the answer then fail, leaving an approved count whose figures
--    rest on an answer that exists nowhere -- and the next re-run would quietly
--    book something else.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_rows int; v_status text; v_failed boolean := false;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);
  BEGIN
    -- A plan whose qty_before disagrees with the locked row: refused at the
    -- per-line guard, after the answers would once have been written.
    PERFORM public.apply_count_approval(
      'bb300000-0000-4000-8000-000000000001'::uuid,
      'bb000000-0000-4000-8000-00000000000a'::uuid,
      jsonb_set(bb_plan(), '{0,qty_before}', '99999'::jsonb),
      bb_guard(), 'needs_review', 'approved', bb_order(true));
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;

  SELECT count(*) INTO v_rows FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_failed, 'a plan computed against a moved position is refused');
  PERFORM ok(v_rows = 0, 'and no ordering answer is left behind (got '
    || v_rows || ')');
  PERFORM ok(v_status = 'needs_review', 'and the count is untouched');
END $t$;

-- ---------------------------------------------------------------------------
-- 3. Re-timing the COUNT between the preview and the approval is caught.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_guard jsonb; v_failed boolean := false; v_msg text;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  v_guard := bb_guard();
  -- A second tab corrects the counting time. Not one stock figure moves.
  UPDATE inventory_counts SET effective_at = '2026-12-04T08:00:00Z'
   WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid;

  BEGIN
    PERFORM public.apply_count_approval(
      'bb300000-0000-4000-8000-000000000001'::uuid,
      'bb000000-0000-4000-8000-00000000000a'::uuid,
      bb_plan(), v_guard, 'needs_review', 'approved', bb_order(true));
  EXCEPTION WHEN OTHERS THEN
    v_failed := true; v_msg := SQLERRM;
  END;

  PERFORM ok(v_failed AND v_msg LIKE '%COUNT_PREVIEW_STALE%',
    'a re-timed COUNT is caught by the guard (' || coalesce(v_msg, 'no error') || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 4. A saved answer changing between the preview and the approval is caught.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_guard jsonb; v_failed boolean := false; v_msg text;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  INSERT INTO count_receipt_order (count_id, purchase_id, arrived_after, decided_by)
  VALUES ('bb300000-0000-4000-8000-000000000001'::uuid,
          'bb400000-0000-4000-8000-000000000001'::uuid, true,
          'bb000000-0000-4000-8000-00000000000a'::uuid);

  v_guard := bb_guard();
  -- The answer is withdrawn elsewhere; the plan still assumes it.
  DELETE FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;

  BEGIN
    PERFORM public.apply_count_approval(
      'bb300000-0000-4000-8000-000000000001'::uuid,
      'bb000000-0000-4000-8000-00000000000a'::uuid,
      bb_plan(), v_guard, 'needs_review', 'approved', '[]'::jsonb);
  EXCEPTION WHEN OTHERS THEN
    v_failed := true; v_msg := SQLERRM;
  END;

  PERFORM ok(v_failed AND v_msg LIKE '%COUNT_PREVIEW_STALE%',
    'a withdrawn saved answer is caught by the guard');
END $t$;

-- ---------------------------------------------------------------------------
-- 5. A null answer FORGETS the pair, rather than answering it `false`.
--
--    "I no longer claim to know" and "it arrived before the count" are
--    different statements. Recording the second when the owner said the first
--    would replace one judgement with another they never made.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_rows int;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  INSERT INTO count_receipt_order (count_id, purchase_id, arrived_after, decided_by)
  VALUES ('bb300000-0000-4000-8000-000000000001'::uuid,
          'bb400000-0000-4000-8000-000000000001'::uuid, true,
          'bb000000-0000-4000-8000-00000000000a'::uuid);

  PERFORM public.save_count_receipt_order(
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb000000-0000-4000-8000-00000000000a'::uuid,
    jsonb_build_array(jsonb_build_object(
      'purchase_id', 'bb400000-0000-4000-8000-000000000001',
      'arrived_after', NULL)));

  SELECT count(*) INTO v_rows FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_rows = 0, 'a null answer deletes the row (got ' || v_rows || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 6. An empty array is a no-op, never a clear. A path that never showed the
--    panel must not wipe answers given on a path that did.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_rows int;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  INSERT INTO count_receipt_order (count_id, purchase_id, arrived_after, decided_by)
  VALUES ('bb300000-0000-4000-8000-000000000001'::uuid,
          'bb400000-0000-4000-8000-000000000001'::uuid, true,
          'bb000000-0000-4000-8000-00000000000a'::uuid);

  PERFORM public.save_count_receipt_order(
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb000000-0000-4000-8000-00000000000a'::uuid, '[]'::jsonb);

  SELECT count(*) INTO v_rows FROM count_receipt_order
   WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_rows = 1, 'an empty array leaves the answer in place');
END $t$;

-- ---------------------------------------------------------------------------
-- 7. Editing a count leaves its recorded moment alone unless asked.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_at timestamptz; v_lines jsonb;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  v_lines := jsonb_build_array(jsonb_build_object(
    'id', 'bb500000-0000-4000-8000-000000000001',
    'inventory_item_id', 'bb100000-0000-4000-8000-000000000001',
    'expected_base_qty', 10000, 'counted_base_qty', 9000,
    'variance_base_qty', -1000));

  -- An edit to the notes, saying nothing about the time.
  PERFORM public.apply_count_edit(
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb000000-0000-4000-8000-00000000000a'::uuid,
    'fixed a typo', '2026-12-04', false, NULL,
    v_lines, '[]'::jsonb, NULL, 'needs_review', NULL, false, '[]'::jsonb);

  SELECT effective_at INTO v_at FROM inventory_counts
   WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_at = '2026-12-04T19:00:00Z'::timestamptz,
    'an unrelated edit keeps the recorded moment (' || coalesce(v_at::text, 'null') || ')');

  -- And an explicit clear erases it, because a wrong time must be erasable.
  PERFORM public.apply_count_edit(
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb000000-0000-4000-8000-00000000000a'::uuid,
    'fixed a typo', '2026-12-04', true, NULL,
    v_lines, '[]'::jsonb, NULL, 'needs_review', NULL, false, '[]'::jsonb);

  SELECT effective_at INTO v_at FROM inventory_counts
   WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_at IS NULL, 'and an explicit clear erases it');
END $t$;

-- ---------------------------------------------------------------------------
-- 8. A guard with neither new key is accepted unchanged -- the proof that a
--    caller predating these terms is not broken by them.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_qty numeric;
BEGIN
  PERFORM bb_reset();
  PERFORM set_config('request.jwt.claim.sub',
                     'bb000000-0000-4000-8000-00000000000a', true);

  PERFORM public.apply_count_approval(
    'bb300000-0000-4000-8000-000000000001'::uuid,
    'bb000000-0000-4000-8000-00000000000a'::uuid,
    bb_plan(),
    (bb_guard() - 'count_effective_at') - 'receipt_order',
    'needs_review', 'approved', '[]'::jsonb);

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'bb100000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_qty = 9000,
    'a guard without the count-scoped terms still applies (' || v_qty || ')');
END $t$;

-- Clean up, so a re-run starts from the same place.
SELECT bb_reset();
DELETE FROM inventory_count_items
 WHERE count_id = 'bb300000-0000-4000-8000-000000000001'::uuid;
DELETE FROM inventory_counts
 WHERE id = 'bb300000-0000-4000-8000-000000000001'::uuid;
DELETE FROM purchases
 WHERE id = 'bb400000-0000-4000-8000-000000000001'::uuid;
DELETE FROM inventory_items
 WHERE id = 'bb100000-0000-4000-8000-000000000001'::uuid;
