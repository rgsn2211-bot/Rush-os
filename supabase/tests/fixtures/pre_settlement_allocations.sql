-- Accrued days and receipts shaped like production, created BEFORE
-- 20260810_settlement_allocations runs, so its backfill has real history to
-- replay. Against an empty cluster every assertion passes vacuously.
--
-- The live shape: 560 of 561 accrued days reading `pending` while 4.9 of the
-- 5.56 million fils accrued had arrived, because receipts went into the pooled
-- payment ledger and nothing ever touched the days.

INSERT INTO auth.users (id, email)
VALUES ('22222222-2222-2222-2222-222222222222', 'owner@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
 WHERE id = '22222222-2222-2222-2222-222222222222';

-- ---- card: accrues GROSS, so the processor's cut retires days -------------
-- Four days of 10,000 = 40,000 accrued. A 25,000 payout and a 3,000 processing
-- fee: 28,000 retiring, so two days clear, the third is part paid, the fourth
-- is untouched.
INSERT INTO settlements
  (id, channel, period_label, sales_date, expected_fils, gross_fils, created_by)
VALUES
  ('aa000001-0000-0000-0000-000000000001', 'card', '2026-09-01', '2026-09-01',
   10000, 10000, '22222222-2222-2222-2222-222222222222'),
  ('aa000001-0000-0000-0000-000000000002', 'card', '2026-09-02', '2026-09-02',
   10000, 10000, '22222222-2222-2222-2222-222222222222'),
  ('aa000001-0000-0000-0000-000000000003', 'card', '2026-09-03', '2026-09-03',
   10000, 10000, '22222222-2222-2222-2222-222222222222'),
  ('aa000001-0000-0000-0000-000000000004', 'card', '2026-09-04', '2026-09-04',
   10000, 10000, '22222222-2222-2222-2222-222222222222');

INSERT INTO settlement_payments
  (id, channel, kind, amount_fils, received_on, created_by)
VALUES
  ('bb000001-0000-0000-0000-000000000001', 'card', 'payout', 25000,
   '2026-09-10', '22222222-2222-2222-2222-222222222222');

INSERT INTO settlement_payments
  (id, channel, kind, fee_kind, amount_fils, period_from, period_to, created_by)
VALUES
  ('bb000001-0000-0000-0000-000000000002', 'card', 'commission', 'processing',
   3000, '2026-09-01', '2026-09-30',
   '22222222-2222-2222-2222-222222222222');

-- ---- delivery: accrues NET, so a per-order commission retires nothing -----
-- Two days of 7,100 net = 14,200 accrued, a 7,100 payout, and a 2,900 per-order
-- commission the owner recorded for information — 2,900 that is ALREADY inside
-- the 14,200. The pooled ledger subtracted it anyway and reported 4,200 owed;
-- the truth is 7,100.
INSERT INTO settlements
  (id, channel, platform, period_label, sales_date, expected_fils, gross_fils,
   accrued_fee_fils, created_by)
VALUES
  ('aa000002-0000-0000-0000-000000000001', 'delivery', 'FixturePlat',
   '2026-09-01', '2026-09-01', 7100, 10000, 2900,
   '22222222-2222-2222-2222-222222222222'),
  ('aa000002-0000-0000-0000-000000000002', 'delivery', 'FixturePlat',
   '2026-09-02', '2026-09-02', 7100, 10000, 2900,
   '22222222-2222-2222-2222-222222222222');

INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, received_on, created_by)
VALUES
  ('bb000002-0000-0000-0000-000000000001', 'delivery', 'FixturePlat', 'payout',
   7100, '2026-09-10', '22222222-2222-2222-2222-222222222222');

INSERT INTO settlement_payments
  (id, channel, platform, kind, fee_kind, amount_fils, period_from, period_to,
   created_by)
VALUES
  ('bb000002-0000-0000-0000-000000000002', 'delivery', 'FixturePlat',
   'commission', 'order_commission', 2900, '2026-09-01', '2026-09-30',
   '22222222-2222-2222-2222-222222222222');

-- ---- a day the retired confirm path had settled --------------------------
-- The one row in 561 that was ever confirmed. `actual_fils` becomes
-- `retired_fils` and the day must stay settled.
INSERT INTO settlements
  (id, channel, period_label, sales_date, expected_fils, gross_fils,
   actual_fils, received_on, status, created_by)
VALUES
  ('aa000003-0000-0000-0000-000000000001', 'benefitpay', '2026-09-01',
   '2026-09-01', 5000, 5000, 5000, '2026-09-05', 'received',
   '22222222-2222-2222-2222-222222222222');

-- ---- money with no accrued day waiting for it ----------------------------
-- A payout on a channel that accrued nothing. It must be reported as unplaced,
-- not quietly absorbed by some other channel's days.
INSERT INTO settlement_payments
  (id, channel, kind, amount_fils, received_on, created_by)
VALUES
  ('bb000003-0000-0000-0000-000000000001', 'benefitpay', 'payout', 9000,
   '2026-09-20', '22222222-2222-2222-2222-222222222222');
