-- Assertions for 20260804_inventory_cost_history's data backfill.
--
-- Run with:  scripts/dev-db.sh backfill
--
-- Lives outside supabase/tests/*.sql on purpose: the ordinary `test` runner
-- replays every migration first, so there would be no pre-migration inventory
-- for the backfill to act on and every assertion here would pass vacuously.
--
-- What the backfill must and must not do:
--   * replay what IS reconstructible — approved purchase lines and the usage
--     ledger;
--   * leave the running position NULL where it is not knowable, because counts
--     revalued stock in place and recorded nothing;
--   * put the remaining gap in one 'opening' row per item rather than smoothing
--     it away. That gap is the size of what this ledger exists to stop losing,
--     and for one fixture item it is a value no purchase can explain.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_qty   numeric;
  v_val   bigint;
  v_n     int;
  v_open  bigint;
BEGIN
  -- ---- 1. purchases and consumption were replayed --------------------------
  SELECT count(*) INTO v_n FROM inventory_cost_history
   WHERE source_type = 'purchase';
  IF v_n IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'expected 3 purchase rows (3 approved lines), found %', v_n;
  END IF;

  -- The voided purchase moved no stock, so it must not appear.
  IF EXISTS (
    SELECT 1 FROM inventory_cost_history
     WHERE source_id = 'dddddddd-0000-0000-0000-000000000005'
  ) THEN
    RAISE EXCEPTION 'a voided purchase was backfilled as a stock movement';
  END IF;

  SELECT count(*) INTO v_n FROM inventory_cost_history
   WHERE source_type = 'pos_import';
  IF v_n IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'expected 2 consumption rows, found %', v_n;
  END IF;
  RAISE NOTICE 'ok  approved purchases and ledger consumption were replayed';

  -- ---- 2. consumption is signed the other way -----------------------------
  -- `inventory_usage` stores consumption as a POSITIVE quantity; a stock
  -- movement of the same event is negative. Getting this backwards would double
  -- every item's position instead of reducing it.
  IF EXISTS (
    SELECT 1 FROM inventory_cost_history
     WHERE source_type IN ('pos_import', 'waste', 'count') AND qty_delta > 0
  ) THEN
    RAISE EXCEPTION 'consumption was backfilled as stock coming in';
  END IF;
  RAISE NOTICE 'ok  consumption reduces the position, as a movement must';

  -- ---- 3. every item reconciles to what is actually on its books ----------
  -- The deltas must sum to the item's own stock_base_qty / stock_value_fils.
  -- This is the test that the 'opening' row absorbs exactly the right gap, and
  -- it is the whole point of the backfill: a panel that does not add up to the
  -- item is worse than no panel.
  SELECT count(*) INTO v_n FROM (
    SELECT i.id,
           i.stock_base_qty   - coalesce(sum(h.qty_delta), 0)   AS dq,
           i.stock_value_fils - coalesce(sum(h.value_delta), 0) AS dv
      FROM inventory_items i
      LEFT JOIN inventory_cost_history h ON h.inventory_item_id = i.id
     GROUP BY i.id, i.stock_base_qty, i.stock_value_fils
  ) t WHERE dq IS DISTINCT FROM 0 OR dv IS DISTINCT FROM 0;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% item(s) do not reconcile with their own history', v_n;
  END IF;
  RAISE NOTICE 'ok  every item''s history sums to the stock it actually holds';

  -- ---- 4. the unexplainable value is isolated, not smoothed away ----------
  -- Revalued Powder: 1000 g in at 6100, 500 g out at 3050, 500 g left — which
  -- should be worth 3050, but the books say 3269. The 219 fils difference is a
  -- count revaluation nobody recorded, and it belongs in the opening row where
  -- it can be seen.
  SELECT value_delta INTO v_open FROM inventory_cost_history
   WHERE inventory_item_id = 'cccccccc-0000-0000-0000-000000000002'
     AND source_type = 'opening';
  IF v_open IS NULL THEN
    RAISE EXCEPTION 'the unexplainable value was smoothed into the purchases';
  END IF;
  IF v_open IS DISTINCT FROM 219 THEN
    RAISE EXCEPTION 'the opening gap is % fils, expected 219', v_open;
  END IF;
  RAISE NOTICE
    'ok  219 fils no purchase can explain is isolated in an opening row';

  -- ---- 5. an explained item gets NO opening row ---------------------------
  IF EXISTS (
    SELECT 1 FROM inventory_cost_history
     WHERE inventory_item_id = 'cccccccc-0000-0000-0000-000000000001'
       AND source_type = 'opening'
  ) THEN
    RAISE EXCEPTION
      'an item whose purchases explain its position was given an opening row';
  END IF;
  RAISE NOTICE 'ok  an item that adds up is left alone';

  -- ---- 6. seeded stock with no purchases is all opening -------------------
  SELECT qty_delta, value_delta INTO v_qty, v_val
    FROM inventory_cost_history
   WHERE inventory_item_id = 'cccccccc-0000-0000-0000-000000000003';
  IF v_qty IS DISTINCT FROM 2000 OR v_val IS DISTINCT FROM 8000 THEN
    RAISE EXCEPTION 'seeded stock backfilled as % / %, expected 2000 / 8000',
      v_qty, v_val;
  END IF;
  RAISE NOTICE 'ok  seeded opening stock is recorded as exactly that';

  -- ---- 7. a zero-value receipt is kept as a zero-value receipt ------------
  -- Five items sit on stock worth nothing from zero-value receipts. Inventing a
  -- cost for them here would hide the very thing the panel must show.
  SELECT qty_delta, value_delta INTO v_qty, v_val
    FROM inventory_cost_history
   WHERE inventory_item_id = 'cccccccc-0000-0000-0000-000000000004'
     AND source_type = 'purchase';
  IF v_qty IS DISTINCT FROM 1000 OR v_val IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'the free receipt became % / %', v_qty, v_val;
  END IF;
  RAISE NOTICE 'ok  stock received at no cost stays recorded at no cost';

  -- ---- 8. the running position is NULL, not invented ---------------------
  IF EXISTS (
    SELECT 1 FROM inventory_cost_history
     WHERE note LIKE 'backfilled%' AND qty_after IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'a backfilled row claims a running position that is not reconstructible';
  END IF;
  RAISE NOTICE 'ok  what cannot be reconstructed is left blank, not guessed';

  -- ---- 9. the opening row sorts first ------------------------------------
  SELECT count(*) INTO v_n
    FROM inventory_cost_history o
   WHERE o.source_type = 'opening'
     AND EXISTS (
       SELECT 1 FROM inventory_cost_history h
        WHERE h.inventory_item_id = o.inventory_item_id AND h.seq < o.seq
     );
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION '% opening row(s) sort after a movement', v_n;
  END IF;
  -- And there is something to be wrong about.
  SELECT count(*) INTO v_n FROM inventory_cost_history
   WHERE source_type = 'opening';
  IF v_n = 0 THEN
    RAISE EXCEPTION 'no opening rows exist, so case 9 proves nothing';
  END IF;
  RAISE NOTICE 'ok  % opening row(s), all sorting before their movements', v_n;
END $$;

\echo 'backfill/cost_history.sql: all cases passed'
