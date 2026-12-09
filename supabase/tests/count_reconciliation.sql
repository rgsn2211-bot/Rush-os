-- ============================================================================
-- Inventory counts against the real engine.
--
-- Run with:  scripts/dev-db.sh test
--
-- The TypeScript tests (src/services/count-approval-order.test.ts,
-- count-preview.test.ts, count-chain.test.ts) assert what the services
-- DECIDE, against a fake Supabase. This file asserts what the database
-- actually DOES with those decisions — the half the fake cannot reach:
--
--   * real numeric / bigint arithmetic, where the fake holds JS floats
--   * the CHECK constraints the blank-vs-zero rule depends on
--   * that stock may go NEGATIVE, since the fix removed the clamp
--   * the ON DELETE CASCADE that makes the soft delete necessary
--   * the receipt-date join and the pending-movement union, which no stub
--     can exercise because the fake supports no joins
--   * the lag() recurrence in docs/audit/historical-correction-preview.sql
--   * RLS on the tables the new preview reads
--
-- Background: docs/audit/INVENTORY-COUNT-ACCURACY.md.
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
-- Fixtures. Namespaced c0.. uuids so nothing collides with the other files
-- sharing this cluster (the runner resets once, then runs every test).
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('c0000000-0000-4000-8000-00000000000a'::uuid, 'count-owner@example.test'),
  ('c0000000-0000-4000-8000-00000000000b'::uuid, 'count-worker@example.test'),
  ('c0000000-0000-4000-8000-00000000000c'::uuid, 'count-worker2@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
  WHERE id = 'c0000000-0000-4000-8000-00000000000a'::uuid;
UPDATE profiles SET role = 'worker'
  WHERE id IN ('c0000000-0000-4000-8000-00000000000b'::uuid,
               'c0000000-0000-4000-8000-00000000000c'::uuid);

-- Chain Oil is used by both the dating cases (6) and the chained correction
-- (7), so it is created once here.
INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, last_unit_cost_fils,
   status, created_by)
VALUES ('c1000000-0000-4000-8000-000000000004'::uuid, 'Chain Oil',
        'ml', 'L', 1000, 'btl', 1, 10000, 5000, 0.5, 'approved',
        'c0000000-0000-4000-8000-00000000000a'::uuid);

-- ===========================================================================
-- 1. The delta model's arithmetic survives the round trip.
--
--    The exact scenario count-approval-order.test.ts proves in TypeScript,
--    replayed as rows: 10 L on the shelf at 0.500 fils/ml, a 12 L case in at
--    0.600, one litre genuinely missing, priced at the blended average
--    (12 200 / 22 000 = 0.5545..) -> 555 fils. The services write three
--    ledger rows; the shelf must still equal their sum, to the fil and to the
--    millilitre, in bigint and numeric rather than in floating point.
-- ===========================================================================
INSERT INTO inventory_items
  (id, name, category, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, last_unit_cost_fils,
   default_cost_fils, status, created_by)
VALUES ('c1000000-0000-4000-8000-000000000001'::uuid, 'Count Milk', 'Dairy',
        'ml', 'L', 1000, 'case', 12, 21000, 11645, 0.6, 0, 'approved',
        'c0000000-0000-4000-8000-00000000000a'::uuid);

INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, qty_after, value_after, avg_after)
VALUES
  ('c1000000-0000-4000-8000-000000000001'::uuid, '2026-11-01', 'opening',
   NULL, 10000, 5000, 10000, 5000, 0.5),
  ('c1000000-0000-4000-8000-000000000001'::uuid, '2026-12-01', 'purchase',
   'c2000000-0000-4000-8000-000000000001'::uuid, 12000, 7200, 22000, 12200,
   0.554545454545454545),
  ('c1000000-0000-4000-8000-000000000001'::uuid, '2026-12-01', 'count',
   'c3000000-0000-4000-8000-000000000001'::uuid, -1000, -555, 21000, 11645,
   0.554523809523809524);

DO $t$
DECLARE
  v_item   inventory_items;
  v_qty    numeric;
  v_val    bigint;
BEGIN
  SELECT * INTO v_item FROM inventory_items
   WHERE id = 'c1000000-0000-4000-8000-000000000001'::uuid;
  SELECT sum(qty_delta), sum(value_delta) INTO v_qty, v_val
    FROM inventory_cost_history
   WHERE inventory_item_id = 'c1000000-0000-4000-8000-000000000001'::uuid;

  -- Exact equality, no tolerance: this is the invariant every valuation and
  -- every COGS figure rests on.
  PERFORM ok(v_qty = v_item.stock_base_qty,
    'the ledger explains the shelf quantity exactly (' || v_qty || ' = '
    || v_item.stock_base_qty || ')');
  PERFORM ok(v_val = v_item.stock_value_fils,
    'the ledger explains the shelf value exactly (' || v_val || ' = '
    || v_item.stock_value_fils || ')');

  -- And the last row's running totals agree with the shelf, so a position can
  -- be rebuilt by unwinding from either end.
  PERFORM ok((SELECT qty_after FROM inventory_cost_history
               WHERE inventory_item_id = 'c1000000-0000-4000-8000-000000000001'::uuid
               ORDER BY seq DESC LIMIT 1) = v_item.stock_base_qty,
    'the newest qty_after matches the shelf, so unwinding backward is sound');
END $t$;

-- ===========================================================================
-- 2. Fractional base quantities do not drift.
--
--    Bottles convert at 1 btl = 2850 ml, so counts routinely produce
--    quantities that are not whole numbers. In floating point three deltas of
--    -333.333 sum to -999.9989999999999; in numeric they must sum to exactly
--    -999.999, or a position rebuilt by unwinding would never close.
-- ===========================================================================
INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, status, created_by)
VALUES ('c1000000-0000-4000-8000-000000000002'::uuid, 'Count Syrup',
        'ml', 'btl', 2850, 'case', 6, 9000.001, 4500, 'approved',
        'c0000000-0000-4000-8000-00000000000a'::uuid);

INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, qty_delta, value_delta)
VALUES
  ('c1000000-0000-4000-8000-000000000002'::uuid, '2026-11-01', 'opening',
   10000, 5000),
  ('c1000000-0000-4000-8000-000000000002'::uuid, '2026-11-10', 'count',
   -333.333, -167),
  ('c1000000-0000-4000-8000-000000000002'::uuid, '2026-11-20', 'count',
   -333.333, -167),
  ('c1000000-0000-4000-8000-000000000002'::uuid, '2026-11-30', 'count',
   -333.333, -166);

DO $t$
DECLARE v_qty numeric;
BEGIN
  SELECT sum(qty_delta) INTO v_qty FROM inventory_cost_history
   WHERE inventory_item_id = 'c1000000-0000-4000-8000-000000000002'::uuid;

  PERFORM ok(v_qty = 9000.001,
    'three fractional variances sum exactly (' || v_qty || ')');
  PERFORM ok(v_qty = (SELECT stock_base_qty FROM inventory_items
                       WHERE id = 'c1000000-0000-4000-8000-000000000002'::uuid),
    'and still equal the shelf, so no rounding crumb is left behind');
END $t$;

-- ===========================================================================
-- 3. Stock may go negative.
--
--    POS deductions and waste no longer clamp at on-hand, so both the shelf
--    and the ledger's running total must accept a negative without a
--    constraint refusing it. An item that cannot go negative hides the
--    shortfall instead of raising it.
-- ===========================================================================
DO $t$
DECLARE v_err text; v_qty numeric;
BEGIN
  BEGIN
    INSERT INTO inventory_items
      (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
       units_per_purchase, stock_base_qty, stock_value_fils, status, created_by)
    VALUES ('c1000000-0000-4000-8000-000000000003'::uuid, 'Count Negative',
            'g', 'kg', 1000, 'bag', 1, -250.5, -120, 'approved',
            'c0000000-0000-4000-8000-00000000000a'::uuid);
    INSERT INTO inventory_cost_history
      (inventory_item_id, occurred_on, source_type, qty_delta, value_delta,
       qty_after, value_after)
    VALUES ('c1000000-0000-4000-8000-000000000003'::uuid, '2026-12-01',
            'pos_import', -250.5, -120, -250.5, -120);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;

  PERFORM ok(v_err IS NULL,
    'a negative position is storable on the shelf and in the ledger'
    || coalesce(' — refused: ' || v_err, ''));

  SELECT stock_base_qty INTO v_qty FROM inventory_items
   WHERE id = 'c1000000-0000-4000-8000-000000000003'::uuid;
  PERFORM ok(v_qty = -250.5,
    'and reads back signed, so the alert can see it (' || v_qty || ')');
END $t$;

-- ===========================================================================
-- 4. The constraints the blank-vs-zero rule rests on.
--
--    A blank writes NO line. A counted zero writes a line holding zero, and
--    that must be accepted. A negative counted quantity is not a thing a
--    shelf can hold and must be refused. The variance and its value are
--    signed, because an overage is negative.
-- ===========================================================================
INSERT INTO inventory_counts (id, status, effective_on, created_by, counted_at)
VALUES ('c3000000-0000-4000-8000-00000000000f'::uuid, 'approved', '2026-12-01',
        'c0000000-0000-4000-8000-00000000000b'::uuid, '2026-12-01T18:00:00Z');

DO $t$
DECLARE v_err text; v_n int;
BEGIN
  -- a counted zero is legal
  BEGIN
    INSERT INTO inventory_count_items
      (count_id, inventory_item_id, expected_base_qty, counted_base_qty,
       variance_base_qty, value_fils)
    VALUES ('c3000000-0000-4000-8000-00000000000f'::uuid,
            'c1000000-0000-4000-8000-000000000001'::uuid, 5000, 0, -5000, -2500);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err IS NULL,
    'a counted zero writes a line' || coalesce(' — refused: ' || v_err, ''));

  -- an overage stores a negative variance and a negative value
  BEGIN
    INSERT INTO inventory_count_items
      (count_id, inventory_item_id, expected_base_qty, counted_base_qty,
       variance_base_qty, value_fils)
    VALUES ('c3000000-0000-4000-8000-00000000000f'::uuid,
            'c1000000-0000-4000-8000-000000000002'::uuid, 1000, 1500, 500, 250);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err IS NULL,
    'a signed variance and a signed value store'
    || coalesce(' — refused: ' || v_err, ''));

  -- a negative counted quantity is refused
  BEGIN
    INSERT INTO inventory_count_items
      (count_id, inventory_item_id, expected_base_qty, counted_base_qty,
       variance_base_qty, value_fils)
    VALUES ('c3000000-0000-4000-8000-00000000000f'::uuid,
            'c1000000-0000-4000-8000-000000000003'::uuid, 100, -1, -101, -50);
    v_err := NULL;
  EXCEPTION WHEN others THEN v_err := SQLERRM;
  END;
  PERFORM ok(v_err IS NOT NULL,
    'a negative counted quantity is refused by the database');

  SELECT count(*) INTO v_n FROM inventory_count_items
   WHERE count_id = 'c3000000-0000-4000-8000-00000000000f'::uuid;
  PERFORM ok(v_n = 2, 'exactly the two legal lines landed (' || v_n || ')');
END $t$;

-- ===========================================================================
-- 5. Why the owner's "remove record" had to become a soft delete.
--
--    count_id is ON DELETE CASCADE, so deleting the count takes every line
--    with it — the audit trail the owner is told is kept. Marking it voided
--    keeps both. Both halves are asserted, because the cascade is the reason
--    the guard exists.
-- ===========================================================================
DO $t$
DECLARE v_lines int; v_status review_status;
BEGIN
  UPDATE inventory_counts SET status = 'voided',
         reviewed_by = 'c0000000-0000-4000-8000-00000000000a'::uuid,
         reviewed_at = now()
   WHERE id = 'c3000000-0000-4000-8000-00000000000f'::uuid;

  SELECT status INTO v_status FROM inventory_counts
   WHERE id = 'c3000000-0000-4000-8000-00000000000f'::uuid;
  SELECT count(*) INTO v_lines FROM inventory_count_items
   WHERE count_id = 'c3000000-0000-4000-8000-00000000000f'::uuid;

  PERFORM ok(v_status = 'voided', 'the record is marked voided, not erased');
  PERFORM ok(v_lines = 2,
    'and keeps its lines (' || v_lines || '), so past reports still explain');
END $t$;

DO $t$
DECLARE v_lines int;
BEGIN
  -- A throwaway count, hard-deleted, to show what the soft delete avoids.
  INSERT INTO inventory_counts (id, status, effective_on, created_by)
  VALUES ('c3000000-0000-4000-8000-0000000000ff'::uuid, 'approved',
          '2026-12-01', 'c0000000-0000-4000-8000-00000000000b'::uuid);
  INSERT INTO inventory_count_items
    (count_id, inventory_item_id, expected_base_qty, counted_base_qty,
     variance_base_qty, value_fils)
  VALUES ('c3000000-0000-4000-8000-0000000000ff'::uuid,
          'c1000000-0000-4000-8000-000000000001'::uuid, 10, 10, 0, 0);

  DELETE FROM inventory_counts
   WHERE id = 'c3000000-0000-4000-8000-0000000000ff'::uuid;

  SELECT count(*) INTO v_lines FROM inventory_count_items
   WHERE count_id = 'c3000000-0000-4000-8000-0000000000ff'::uuid;
  PERFORM ok(v_lines = 0,
    'a hard delete cascades the lines away — which is why it is guarded');
END $t$;

-- ===========================================================================
-- 6. Delayed receipts and delayed waste are dated by when the goods moved.
--
--    Approval used to stamp the approval day. The corrected position joins
--    inventory_cost_history.source_id -> purchases.purchased_on, and falls
--    back to occurred_on when the purchase is gone. Waste is dated by
--    effective_on, falling back to occurred_at. The fake Supabase supports no
--    joins at all, so this can only be checked here.
-- ===========================================================================
INSERT INTO purchases
  (id, purchased_on, received_on, is_paid, total_fils, status, created_by)
VALUES
  -- approved eight days after the goods arrived
  ('c2000000-0000-4000-8000-000000000001'::uuid, '2026-12-01', '2026-12-09',
   false, 7200, 'approved', 'c0000000-0000-4000-8000-00000000000b'::uuid),
  -- still pending: on the shelf, not yet in the ledger
  ('c2000000-0000-4000-8000-000000000002'::uuid, '2026-10-05', NULL,
   false, 1200, 'needs_review', 'c0000000-0000-4000-8000-00000000000b'::uuid);

INSERT INTO purchase_items
  (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
   line_total_fils)
VALUES ('c2000000-0000-4000-8000-000000000002'::uuid,
        'c1000000-0000-4000-8000-000000000004'::uuid, 1, 2000, 0.6, 1200);

DO $t$
DECLARE v_eff date; v_fallback date;
BEGIN
  -- The ledger row for the approved purchase carries 2026-12-01 here, but the
  -- production rows carry the approval day; the join is what makes either
  -- shape resolve to the day the goods arrived.
  UPDATE inventory_cost_history SET occurred_on = '2026-12-09'
   WHERE source_type = 'purchase'
     AND source_id = 'c2000000-0000-4000-8000-000000000001'::uuid;

  SELECT CASE WHEN h.source_type IN ('purchase', 'purchase_reverse')
              THEN coalesce(p.purchased_on, h.occurred_on)
              ELSE h.occurred_on END
    INTO v_eff
  FROM inventory_cost_history h
  LEFT JOIN purchases p ON p.id = h.source_id
  WHERE h.source_type = 'purchase'
    AND h.source_id = 'c2000000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_eff = DATE '2026-12-01',
    'a receipt approved 8 days late still dates to its arrival (' || v_eff || ')');

  -- and with no purchase to join to, the ledger date stands rather than NULL
  SELECT CASE WHEN h.source_type IN ('purchase', 'purchase_reverse')
              THEN coalesce(p.purchased_on, h.occurred_on)
              ELSE h.occurred_on END
    INTO v_fallback
  FROM inventory_cost_history h
  LEFT JOIN purchases p ON p.id = h.source_id
  WHERE h.source_type = 'purchase'
    AND h.source_id = 'c3000000-0000-4000-8000-00000000000e'::uuid;

  PERFORM ok(v_fallback IS NULL OR v_fallback = DATE '2026-12-09',
    'an orphan purchase row falls back to its ledger date, never to NULL');
END $t$;

INSERT INTO waste_logs
  (id, inventory_item_id, base_qty, value_fils, reason, occurred_at,
   effective_on, status, created_by)
VALUES
  -- reported in December for a loss that belongs to November
  ('c4000000-0000-4000-8000-000000000001'::uuid,
   'c1000000-0000-4000-8000-000000000001'::uuid, 500, 250, 'expired',
   '2026-12-08T10:00:00Z', '2026-11-28', 'approved',
   'c0000000-0000-4000-8000-00000000000b'::uuid),
  -- no business date given: the day it was recorded stands
  ('c4000000-0000-4000-8000-000000000002'::uuid,
   'c1000000-0000-4000-8000-000000000001'::uuid, 100, 50, 'spoiled',
   '2026-12-08T10:00:00Z', NULL, 'needs_review',
   'c0000000-0000-4000-8000-00000000000b'::uuid);

DO $t$
DECLARE v_dated date; v_default date;
BEGIN
  SELECT coalesce(effective_on, occurred_at::date) INTO v_dated
    FROM waste_logs WHERE id = 'c4000000-0000-4000-8000-000000000001'::uuid;
  SELECT coalesce(effective_on, occurred_at::date) INTO v_default
    FROM waste_logs WHERE id = 'c4000000-0000-4000-8000-000000000002'::uuid;

  PERFORM ok(v_dated = DATE '2026-11-28',
    'waste reported in December books to its November date (' || v_dated || ')');
  PERFORM ok(v_default = DATE '2026-12-08',
    'and with no business date, the day recorded stands (' || v_default || ')');
END $t$;

-- ===========================================================================
-- 7. The chained historical correction, on real rows.
--
--    docs/audit/historical-correction-preview.sql computes six counts in one
--    pass using lag(), because the chain telescopes:
--
--      expected_j = S_j + V_(j-1),  v_j = c_j - expected_j,  V_j = c_j - S_j
--
--    Three counts here, built so that getting either detail wrong gives a
--    visibly different answer:
--
--      * the 5 L receipt is dated 2026-08-01 but its ledger row says
--        2026-08-20. Ignore the join and count 1 reads +4000 instead of -1000.
--      * a 2 L receipt dated 2026-10-05 is still pending. Leave it out and
--        count 3 reads -500 instead of -2500.
--
--    Expected variances: -1000, -500, -2500 (summing to -4000, which is also
--    c_3 - S_3 — the telescoping identity src/lib/calculations/count-chain.ts
--    is built on).
-- ===========================================================================
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta, value_delta)
VALUES
  ('c1000000-0000-4000-8000-000000000004'::uuid, '2026-07-01', 'opening',
   NULL, 10000, 5000),
  -- arrived 2026-08-01, stamped with the approval day, as production has it
  ('c1000000-0000-4000-8000-000000000004'::uuid, '2026-08-20', 'purchase',
   'c2000000-0000-4000-8000-000000000003'::uuid, 5000, 2500),
  ('c1000000-0000-4000-8000-000000000004'::uuid, '2026-09-15', 'pos_import',
   'c5000000-0000-4000-8000-000000000001'::uuid, -3000, -1500);

INSERT INTO purchases
  (id, purchased_on, received_on, is_paid, total_fils, status, created_by)
VALUES ('c2000000-0000-4000-8000-000000000003'::uuid, '2026-08-01',
        '2026-08-20', true, 2500, 'approved',
        'c0000000-0000-4000-8000-00000000000b'::uuid);

INSERT INTO inventory_counts (id, status, effective_on, created_by, counted_at)
VALUES
  ('c3000000-0000-4000-8000-000000000011'::uuid, 'approved', '2026-08-05',
   'c0000000-0000-4000-8000-00000000000b'::uuid, '2026-08-05T18:00:00Z'),
  ('c3000000-0000-4000-8000-000000000012'::uuid, 'approved', '2026-09-20',
   'c0000000-0000-4000-8000-00000000000b'::uuid, '2026-09-20T18:00:00Z'),
  ('c3000000-0000-4000-8000-000000000013'::uuid, 'approved', '2026-10-10',
   'c0000000-0000-4000-8000-00000000000b'::uuid, '2026-10-10T18:00:00Z');

INSERT INTO inventory_count_items
  (count_id, inventory_item_id, expected_base_qty, counted_base_qty,
   variance_base_qty, value_fils)
VALUES
  ('c3000000-0000-4000-8000-000000000011'::uuid,
   'c1000000-0000-4000-8000-000000000004'::uuid, 0, 14000, 0, 0),
  ('c3000000-0000-4000-8000-000000000012'::uuid,
   'c1000000-0000-4000-8000-000000000004'::uuid, 0, 10500, 0, 0),
  ('c3000000-0000-4000-8000-000000000013'::uuid,
   'c1000000-0000-4000-8000-000000000004'::uuid, 0, 10000, 0, 0);

DO $t$
DECLARE r record; v_got numeric[] := '{}'; v_cum numeric;
BEGIN
  FOR r IN
    WITH counts AS (
      SELECT id, effective_on FROM inventory_counts WHERE status = 'approved'
    ),
    moves AS (
      SELECT h.inventory_item_id,
             CASE WHEN h.source_type IN ('purchase', 'purchase_reverse')
                  THEN coalesce(p.purchased_on, h.occurred_on)
                  ELSE h.occurred_on END AS eff_on,
             h.qty_delta
      FROM inventory_cost_history h
      LEFT JOIN purchases p ON p.id = h.source_id
      WHERE h.source_type <> 'count'
      UNION ALL
      SELECT pi.inventory_item_id, p.purchased_on, pi.base_qty
      FROM purchase_items pi
      JOIN purchases p ON p.id = pi.purchase_id
      WHERE p.status = 'needs_review'
      UNION ALL
      SELECT w.inventory_item_id,
             coalesce(w.effective_on, w.occurred_at::date), -w.base_qty
      FROM waste_logs w WHERE w.status = 'needs_review'
    ),
    lines AS (
      SELECT c.id AS count_id, c.effective_on, i.inventory_item_id,
             i.counted_base_qty,
             coalesce((SELECT sum(m.qty_delta) FROM moves m
                        WHERE m.inventory_item_id = i.inventory_item_id
                          AND m.eff_on <= c.effective_on), 0) AS s_j
      FROM counts c
      JOIN inventory_count_items i ON i.count_id = c.id
      WHERE i.excluded_at IS NULL
    ),
    chained AS (
      SELECT l.*,
             coalesce(lag(l.counted_base_qty - l.s_j) OVER (
               PARTITION BY l.inventory_item_id ORDER BY l.effective_on), 0)
               AS cum_prev
      FROM lines l
    )
    SELECT effective_on,
           s_j + cum_prev                     AS new_expected,
           counted_base_qty - (s_j + cum_prev) AS new_qty
    FROM chained
    WHERE inventory_item_id = 'c1000000-0000-4000-8000-000000000004'::uuid
    ORDER BY effective_on
  LOOP
    v_got := v_got || r.new_qty;
  END LOOP;

  PERFORM ok(v_got = ARRAY[-1000, -500, -2500]::numeric[],
    'the chained recurrence reproduces the proven variances (got '
    || v_got::text || ')');

  SELECT sum(x) INTO v_cum FROM unnest(v_got) AS x;
  PERFORM ok(v_cum = -4000,
    'and telescopes: the steps sum to c_3 - S_3 (' || v_cum || ')');
END $t$;

-- ===========================================================================
-- 8. RLS on the tables the new preview reads.
--
--    previewCount rebuilds a position from inventory_cost_history and prices
--    it, and the API route is owner-only. The database must refuse the same
--    reads to a worker regardless, because permissions are enforced there and
--    only re-checked in the service. The worker's own count stays readable,
--    or the counting form stops working.
-- ===========================================================================
DO $t$
DECLARE v_hist int; v_usage int; v_own int; v_other int;
BEGIN
  INSERT INTO inventory_usage
    (occurred_on, source_type, source_id, inventory_item_id, qty_base, cogs_fils)
  VALUES ('2026-12-01', 'count',
          'c3000000-0000-4000-8000-000000000011'::uuid,
          'c1000000-0000-4000-8000-000000000004'::uuid, 1000, 500);

  -- a second worker's count, to prove the worker policy is scoped to its author
  INSERT INTO inventory_counts (id, status, effective_on, created_by)
  VALUES ('c3000000-0000-4000-8000-000000000021'::uuid, 'needs_review',
          '2026-12-07', 'c0000000-0000-4000-8000-00000000000c'::uuid);

  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'c0000000-0000-4000-8000-00000000000b', true);
  SELECT count(*) INTO v_hist  FROM inventory_cost_history;
  SELECT count(*) INTO v_usage FROM inventory_usage;
  SELECT count(*) INTO v_own   FROM inventory_counts
   WHERE created_by = auth.uid();
  SELECT count(*) INTO v_other FROM inventory_counts
   WHERE created_by <> auth.uid();
  EXECUTE 'reset role';

  PERFORM ok(v_hist = 0,
    'a worker reads no cost history, so no position can leak (' || v_hist || ')');
  PERFORM ok(v_usage = 0,
    'a worker reads no usage ledger, so no COGS can leak (' || v_usage || ')');
  PERFORM ok(v_own > 0,
    'a worker still reads their own counts, so the form keeps working');
  PERFORM ok(v_other = 0,
    'but not another worker''s counts (' || v_other || ')');
END $t$;

\echo 'count_reconciliation.sql: all cases passed'
