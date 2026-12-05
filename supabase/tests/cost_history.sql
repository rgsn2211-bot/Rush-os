-- inventory_cost_history: the chain's order, and the backfill (B3-3).
--
-- Run with:  scripts/dev-db.sh test
--
-- Case 1 is here because no application test can reach it. The flaw is that
-- inside ONE transaction `now()` is the transaction's start time, so a reversal
-- and its replacement — which must be written together — share a `created_at`
-- to the microsecond, and an order of (occurred_on, created_at, id) falls
-- through to a random uuid. The stub cannot reproduce it: its sort is stable, so
-- rows come back in insertion order whatever the keys say, and the test passes
-- for the wrong reason.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner  uuid := '22222222-2222-2222-2222-222222222222';
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_item   uuid;
  v_src    uuid := '55555555-5555-4555-8555-555555555555';
  v_times  int;
  v_kinds  text[];
  v_qty    numeric;
  v_val    bigint;
  v_n      int;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_worker, 'worker@example.test'), (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;
  UPDATE profiles SET role = 'owner'  WHERE id = v_owner;

  INSERT INTO inventory_items
    (name, base_unit, stock_unit, base_per_stock, purchase_unit,
     units_per_purchase, stock_base_qty, stock_value_fils, created_by)
  VALUES ('Test Milk', 'ml', 'L', 1000, 'case', 12, 0, 0, v_owner)
  RETURNING id INTO v_item;

  -- ---- 1. a reversal and its replacement, written in one transaction -------
  -- This whole DO block IS one transaction, which is the point.
  INSERT INTO inventory_cost_history
    (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
     value_delta, qty_after, value_after, avg_after)
  VALUES
    (v_item, '2026-07-05', 'purchase',         v_src,  24000,  1000,
     24000, 1000, 1000::numeric / 24000),
    (v_item, '2026-12-05', 'purchase_reverse', v_src, -24000, -1000,
     0, 0, NULL),
    (v_item, '2026-12-05', 'purchase',         v_src,  24000,  1200,
     24000, 1200, 1200::numeric / 24000);

  -- The two December rows really do share a timestamp.
  SELECT count(DISTINCT created_at) INTO v_times
    FROM inventory_cost_history
   WHERE inventory_item_id = v_item AND occurred_on = DATE '2026-12-05';
  IF v_times IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION
      'expected one shared created_at inside the transaction, found %', v_times;
  END IF;
  RAISE NOTICE
    'ok  rows written together share created_at to the microsecond';

  -- Ordered by seq, the chain is in the order it was applied.
  SELECT array_agg(source_type ORDER BY seq) INTO v_kinds
    FROM inventory_cost_history WHERE inventory_item_id = v_item;
  IF v_kinds IS DISTINCT FROM ARRAY['purchase', 'purchase_reverse', 'purchase'] THEN
    RAISE EXCEPTION 'seq order is %, not applied order', v_kinds;
  END IF;
  RAISE NOTICE 'ok  seq orders the chain even when created_at cannot';

  -- ---- 2. the running position reconciles ---------------------------------
  -- The property the breakdown panel depends on: each row's position is the one
  -- before plus its own delta.
  SELECT count(*) INTO v_n FROM (
    SELECT qty_after,
           sum(qty_delta) OVER (ORDER BY seq) AS running
      FROM inventory_cost_history
     WHERE inventory_item_id = v_item
  ) t WHERE qty_after IS DISTINCT FROM running;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% row(s) have a position that does not follow', v_n;
  END IF;
  RAISE NOTICE 'ok  every row''s position follows from the one before it';

  -- ---- 3. the average is the position, and null at zero -------------------
  IF EXISTS (
    SELECT 1 FROM inventory_cost_history
     WHERE inventory_item_id = v_item AND qty_after = 0 AND avg_after IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'an empty position was given an average';
  END IF;
  SELECT qty_after, value_after INTO v_qty, v_val
    FROM inventory_cost_history
   WHERE inventory_item_id = v_item ORDER BY seq DESC LIMIT 1;
  IF round((v_val::numeric / v_qty), 9) IS DISTINCT FROM round(
       (SELECT avg_after FROM inventory_cost_history
         WHERE inventory_item_id = v_item ORDER BY seq DESC LIMIT 1), 9) THEN
    RAISE EXCEPTION 'the stored average does not match its own position';
  END IF;
  RAISE NOTICE 'ok  the average is the position, and there is none of nothing';

  -- ---- 4. a negative position keeps a meaningful average ------------------
  INSERT INTO inventory_cost_history
    (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
     value_delta, qty_after, value_after, avg_after)
  VALUES (v_item, '2026-12-05', 'pos_import', v_src, -36000, -1800,
          -12000, -600, (-600)::numeric / -12000);
  IF (SELECT avg_after FROM inventory_cost_history
       WHERE inventory_item_id = v_item ORDER BY seq DESC LIMIT 1) <= 0 THEN
    RAISE EXCEPTION 'a negative position produced a non-positive average';
  END IF;
  RAISE NOTICE
    'ok  a negative position carries the rate its shortfall is costed at';

  DELETE FROM inventory_cost_history WHERE inventory_item_id = v_item;
  DELETE FROM inventory_items WHERE id = v_item;
END $$;

-- ---- 5. the backfill put 'opening' first ------------------------------------
-- The three backfill INSERTs run in dependency order, not chronological order:
-- the opening position is computed FROM the others, so it is written last and
-- would sort last without the renumbering step. An item's opening stock showing
-- up after its purchases would make the whole panel read backwards.
DO $$
DECLARE
  v_bad int;
BEGIN
  SELECT count(*) INTO v_bad
    FROM inventory_cost_history o
   WHERE o.source_type = 'opening'
     AND EXISTS (
       SELECT 1 FROM inventory_cost_history h
        WHERE h.inventory_item_id = o.inventory_item_id
          AND h.seq < o.seq
     );
  IF v_bad IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% opening row(s) sort after a movement', v_bad;
  END IF;
  RAISE NOTICE 'ok  an opening position sorts before the item''s movements';
END $$;

-- ---- 6. the sequence is ahead of the backfill ------------------------------
-- If the renumbering left the sequence behind, the first live insert would
-- collide with a backfilled seq and interleave into the middle of history.
DO $$
DECLARE
  v_next bigint;
  v_max  bigint;
BEGIN
  SELECT coalesce(max(seq), 0) INTO v_max FROM inventory_cost_history;
  SELECT nextval(pg_get_serial_sequence('inventory_cost_history', 'seq'))
    INTO v_next;
  IF v_next <= v_max THEN
    RAISE EXCEPTION
      'the next seq is % but history already reaches %', v_next, v_max;
  END IF;
  RAISE NOTICE 'ok  the next row sorts after everything backfilled';
END $$;

-- ---- 7. RLS: cost is not worker data ---------------------------------------
-- Same rule as the usage ledger (CLAUDE.md: workers never read cost data).
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_item   uuid;
  v_seen   int;
  v_ok     boolean := false;
BEGIN
  -- Read the item id BEFORE dropping privileges. An `INSERT ... SELECT` whose
  -- SELECT is itself blocked by RLS inserts nothing and succeeds, which looks
  -- exactly like a policy failure — so the row to insert is a literal.
  SELECT id INTO v_item FROM inventory_items LIMIT 1;
  IF v_item IS NULL THEN
    RAISE EXCEPTION 'no inventory item to test against';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';

  SELECT count(*) INTO v_seen FROM inventory_cost_history;

  BEGIN
    INSERT INTO inventory_cost_history
      (inventory_item_id, occurred_on, source_type, qty_delta, value_delta,
       qty_after, value_after)
    VALUES (v_item, '2026-12-05', 'opening', 1, 1, 1, 1);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  EXECUTE 'set local role none';

  IF v_seen IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a worker could read % cost-history row(s)', v_seen;
  END IF;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker could write a cost-history row';
  END IF;
  RAISE NOTICE 'ok  a worker can neither read nor write cost history';
END $$;

\echo 'cost_history.sql: all cases passed'
