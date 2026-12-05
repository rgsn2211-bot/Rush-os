-- Inventory shaped like production, created BEFORE
-- 20260804_inventory_cost_history runs, so its backfill has real rows to work
-- on. Against an empty cluster every backfill assertion passes vacuously.
--
-- Four shapes exist in the live data and the backfill must treat them
-- differently:
--
--   1. An item whose position IS explained by its purchases and consumption.
--      Its rows should reconstruct and leave no opening gap.
--   2. An item whose average is ABOVE its highest-ever purchase price —
--      Vanila Powder (6.5375 against 6.1000), LowFat Milk (0.4787 against
--      0.4125), cling film (385.667 against 366.667). No sequence of purchases
--      can produce that; it came from counts revaluing stock in place, which
--      recorded nothing. The gap must land in an 'opening' row, not be
--      smoothed away.
--   3. An item with seeded opening stock and no purchases at all.
--   4. An item costing ZERO with stock on hand (12oz lids, 8oz lids and three
--      others are in exactly this state, from zero-value receipts).

INSERT INTO auth.users (id, email)
VALUES ('22222222-2222-2222-2222-222222222222', 'owner@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
 WHERE id = '22222222-2222-2222-2222-222222222222';

-- ---- 1. explained: 2 cases in at 500/case, 12 000 ml sold ------------------
-- 24 000 ml in for 1000 fils, 12 000 ml out at the 1000/24000 average (500).
INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, created_by)
VALUES ('cccccccc-0000-0000-0000-000000000001', 'Explained Milk', 'ml', 'L',
        1000, 'case', 12, 12000, 500,
        '22222222-2222-2222-2222-222222222222');

INSERT INTO purchases
  (id, purchased_on, is_paid, total_fils, status, received_on, created_by)
VALUES ('dddddddd-0000-0000-0000-000000000001', '2026-07-05', true, 1000,
        'approved', '2026-07-05', '22222222-2222-2222-2222-222222222222');
INSERT INTO purchase_items
  (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
   line_total_fils)
VALUES ('dddddddd-0000-0000-0000-000000000001',
        'cccccccc-0000-0000-0000-000000000001', 2, 24000, 500, 1000);

INSERT INTO inventory_usage
  (occurred_on, source_type, source_id, inventory_item_id, qty_base, cogs_fils)
VALUES ('2026-07-20', 'pos_import', 'eeeeeeee-0000-0000-0000-000000000001',
        'cccccccc-0000-0000-0000-000000000001', 12000, 500);

-- ---- 2. unexplainable: an average above the highest price ever paid --------
-- 1000 g bought at 6.1 fils/g (6100 fils). 500 g on hand, but valued at
-- 6.5375 fils/g (3269 fils) — 437 fils more than any purchase can account for.
INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, created_by)
VALUES ('cccccccc-0000-0000-0000-000000000002', 'Revalued Powder', 'g', 'kg',
        1000, 'bag', 1, 500, 3269,
        '22222222-2222-2222-2222-222222222222');

INSERT INTO purchases
  (id, purchased_on, is_paid, total_fils, status, received_on, created_by)
VALUES ('dddddddd-0000-0000-0000-000000000002', '2026-07-08', true, 6100,
        'approved', '2026-07-08', '22222222-2222-2222-2222-222222222222');
INSERT INTO purchase_items
  (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
   line_total_fils)
VALUES ('dddddddd-0000-0000-0000-000000000002',
        'cccccccc-0000-0000-0000-000000000002', 1, 1000, 6100, 6100);

INSERT INTO inventory_usage
  (occurred_on, source_type, source_id, inventory_item_id, qty_base, cogs_fils)
VALUES ('2026-08-01', 'pos_import', 'eeeeeeee-0000-0000-0000-000000000002',
        'cccccccc-0000-0000-0000-000000000002', 500, 3050);

-- ---- 3. seeded opening stock, no purchases --------------------------------
INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, created_by)
VALUES ('cccccccc-0000-0000-0000-000000000003', 'Seeded Beans', 'g', 'kg',
        1000, 'bag', 1, 2000, 8000,
        '22222222-2222-2222-2222-222222222222');

-- ---- 4. stock on hand worth nothing ---------------------------------------
INSERT INTO inventory_items
  (id, name, base_unit, stock_unit, base_per_stock, purchase_unit,
   units_per_purchase, stock_base_qty, stock_value_fils, default_cost_fils,
   created_by)
VALUES ('cccccccc-0000-0000-0000-000000000004', 'Free Lids', 'pc', 'sleeve',
        50, 'carton', 20, 1000, 0, 0,
        '22222222-2222-2222-2222-222222222222');

INSERT INTO purchases
  (id, purchased_on, is_paid, total_fils, status, received_on, created_by)
VALUES ('dddddddd-0000-0000-0000-000000000004', '2026-07-05', true, 0,
        'approved', '2026-07-05', '22222222-2222-2222-2222-222222222222');
INSERT INTO purchase_items
  (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
   line_total_fils)
VALUES ('dddddddd-0000-0000-0000-000000000004',
        'cccccccc-0000-0000-0000-000000000004', 1, 1000, 0, 0);

-- A voided purchase, which moved no stock and must NOT be backfilled.
INSERT INTO purchases
  (id, purchased_on, is_paid, total_fils, status, created_by)
VALUES ('dddddddd-0000-0000-0000-000000000005', '2026-07-09', false, 9999,
        'voided', '22222222-2222-2222-2222-222222222222');
INSERT INTO purchase_items
  (purchase_id, inventory_item_id, purchase_qty, base_qty, unit_cost_fils,
   line_total_fils)
VALUES ('dddddddd-0000-0000-0000-000000000005',
        'cccccccc-0000-0000-0000-000000000001', 5, 60000, 9999, 9999);
