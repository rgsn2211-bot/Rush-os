-- Settlement rows shaped like production, created BEFORE
-- 20260807_settlement_dates runs, so its backfill has real nulls to work on.
-- Against an empty cluster every backfill assertion passes vacuously.
--
-- The live shapes this must cover:
--
--   * manual settlements entered with a free-text period label and no sales
--     date at all — invisible to any dated receivable report;
--   * all 187 recorded payouts, none of which carried an invoice period, and
--     some of which predate `received_on` being required;
--   * commission entries with one end of the period recorded or neither.
--
-- `created_at` is set explicitly on every row: the backfill falls back to it,
-- so a row defaulted to now() would assert against today's date and pass
-- whatever the backfill did.

INSERT INTO auth.users (id, email)
VALUES ('22222222-2222-2222-2222-222222222222', 'owner@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
 WHERE id = '22222222-2222-2222-2222-222222222222';

-- ---- settlements -----------------------------------------------------------

-- 1. Manual entry: a period LABEL, which is prose, and no sales date.
INSERT INTO settlements
  (id, channel, platform, period_label, expected_fils, sales_date,
   auto_created, created_by, created_at)
VALUES ('f0000000-0000-0000-0000-000000000001', 'card', NULL,
        'first half of October', 120000, NULL, false,
        '22222222-2222-2222-2222-222222222222', '2026-10-18T09:00:00Z');

-- 2. Auto entry from an approved EOD: already dated, must not move.
INSERT INTO settlements
  (id, channel, platform, period_label, expected_fils, fee_fils, gross_fils,
   sales_date, auto_created, created_by, created_at)
VALUES ('f0000000-0000-0000-0000-000000000002', 'delivery', 'Talabat',
        '2026-10-25', 7500, 2500, 10000, '2026-10-25', true,
        '22222222-2222-2222-2222-222222222222', '2026-10-26T04:00:00Z');

-- ---- settlement_payments: commissions -------------------------------------

-- 3. No period at all.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, fee_type, created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000003', 'card', NULL, 'commission',
        9400, 'Processing fee', '22222222-2222-2222-2222-222222222222',
        '2026-11-03T11:00:00Z');

-- 4. End of the period only.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_to, created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000004', 'delivery', 'Talabat',
        'commission', 25000, '2026-10-31',
        '22222222-2222-2222-2222-222222222222', '2026-11-04T11:00:00Z');

-- 5. Start of the period only.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_from, created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000005', 'benefitpay', NULL,
        'commission', 1200, '2026-09-01',
        '22222222-2222-2222-2222-222222222222', '2026-10-01T11:00:00Z');

-- 6. Both ends, the wrong way round.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_from, period_to,
   created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000006', 'delivery', 'Beanz',
        'commission', 4000, '2026-11-05', '2026-10-25',
        '22222222-2222-2222-2222-222222222222', '2026-11-06T11:00:00Z');

-- 7. Both ends, correctly ordered and spanning a month end. Must not move:
--    this is the row whose apportionment the whole change is for.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_from, period_to,
   created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000007', 'delivery', 'Jahez',
        'commission', 12000, '2026-10-25', '2026-11-05',
        '22222222-2222-2222-2222-222222222222', '2026-11-06T11:00:00Z');

-- ---- settlement_payments: payouts -----------------------------------------

-- 8. No received date.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000008', 'card', NULL, 'payout',
        24565, '22222222-2222-2222-2222-222222222222',
        '2026-11-24T13:00:00Z');

-- 9. A second payout of the identical amount, also undated. Both are genuine
--    (the owner verified the 24.565 pair), so the backfill must keep two rows.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, created_by, created_at)
VALUES ('f1000000-0000-0000-0000-000000000009', 'card', NULL, 'payout',
        24565, '22222222-2222-2222-2222-222222222222',
        '2026-11-24T13:05:00Z');

-- 10. A dated payout, with no period. Must keep its date and its null period:
--     a payout is a day, not an invoice window.
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, received_on, created_by, created_at)
VALUES ('f1000000-0000-0000-0000-00000000000a', 'delivery', 'Talabat',
        'payout', 80000, '2026-11-09',
        '22222222-2222-2222-2222-222222222222', '2026-11-20T13:00:00Z');
