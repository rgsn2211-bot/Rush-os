-- Expenses shaped like the ones in production, created BEFORE
-- 20260728_expense_three_dates runs, so its backfill has real rows to work on.
--
-- Three shapes exist in the live data and the backfill must treat them
-- differently:
--
--   1. A receipt paid on the spot — the movement is dated the same day.
--   2. Recurring arrears — the expense is dated to its period while the
--      movement is dated the day the money actually left, up to twelve weeks
--      later. 865,000 fils on 2026-11-09 covers 2026-08-16 to 2026-11-01.
--   3. A zero-value expense, which posted no movement at all.
--
-- Backfilling `paid_on` from `recognised_on` would be wrong for shape 2, which
-- is most of the value involved.

INSERT INTO auth.users (id, email)
VALUES ('22222222-2222-2222-2222-222222222222', 'owner@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
 WHERE id = '22222222-2222-2222-2222-222222222222';

-- 1. Paid on the spot.
INSERT INTO expenses (id, spent_on, method, account, total_fils, created_by)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001', '2026-09-26', 'Cash',
        'register', 99500, '22222222-2222-2222-2222-222222222222');
INSERT INTO expense_lines (expense_id, category, amount_fils)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001', 'Utilities', 99500);
INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, source_type, source_id, created_by)
VALUES ('out', 'Expense — Cash', 99500, 'Cash', '2026-09-26', true, 'register',
        'expense', 'aaaaaaaa-0000-0000-0000-000000000001',
        '22222222-2222-2222-2222-222222222222');

-- 2. Arrears: the August period, settled on 2026-11-09.
INSERT INTO expenses (id, spent_on, method, account, total_fils, created_by)
VALUES ('aaaaaaaa-0000-0000-0000-000000000002', '2026-08-16', 'Bank transfer',
        'bank', 250000, '22222222-2222-2222-2222-222222222222');
INSERT INTO expense_lines (expense_id, category, amount_fils)
VALUES ('aaaaaaaa-0000-0000-0000-000000000002', 'Rent', 250000);
INSERT INTO cash_movements (direction, reason, amount_fils, method, occurred_on,
                            affects_pl, account, source_type, source_id, created_by)
VALUES ('out', 'Expense — Bank transfer', 250000, 'Bank transfer', '2026-11-09',
        true, 'bank', 'expense', 'aaaaaaaa-0000-0000-0000-000000000002',
        '22222222-2222-2222-2222-222222222222');

-- 3. Zero value, so no movement was ever posted.
INSERT INTO expenses (id, spent_on, method, account, total_fils, created_by)
VALUES ('aaaaaaaa-0000-0000-0000-000000000003', '2026-10-05', 'Cash',
        'register', 0, '22222222-2222-2222-2222-222222222222');
INSERT INTO expense_lines (expense_id, category, amount_fils)
VALUES ('aaaaaaaa-0000-0000-0000-000000000003', 'Other', 0);
