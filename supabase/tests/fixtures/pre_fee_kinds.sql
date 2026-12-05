-- Fee entries shaped like production, created BEFORE
-- 20260809_platform_fee_kinds runs, so its backfill has real free-text labels
-- to classify. Against an empty cluster every assertion passes vacuously.
--
-- The live shapes: the preset labels the form offered per channel, the owner's
-- own typed wording, and entries with no label at all. 236,392 fils of recorded
-- Talabat and Beanz charges sat in this table reducing nothing, because the P&L
-- dropped every delivery entry regardless of what it was.

INSERT INTO auth.users (id, email)
VALUES ('22222222-2222-2222-2222-222222222222', 'owner@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
 WHERE id = '22222222-2222-2222-2222-222222222222';

-- ---- the preset labels ----------------------------------------------------
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_from, period_to, fee_type,
   created_by)
VALUES
  ('e1000000-0000-0000-0000-000000000001', 'card', NULL, 'commission', 4000,
   '2026-10-01', '2026-10-31', 'Processing fee',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-000000000002', 'card', NULL, 'commission', 500,
   '2026-10-01', '2026-10-31', 'Bank charge',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-000000000003', 'delivery', 'Talabat', 'commission',
   25000, '2026-10-01', '2026-10-31', 'Commission',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-000000000004', 'delivery', 'Beanz', 'commission',
   1500, '2026-10-01', '2026-10-31', 'Fixed fee',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-000000000005', 'benefitpay', NULL, 'commission',
   1200, '2026-10-01', '2026-10-31', 'Fee',
   '22222222-2222-2222-2222-222222222222');

-- ---- the owner's own wording ----------------------------------------------
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_from, period_to, fee_type,
   created_by)
VALUES
  ('e1000000-0000-0000-0000-000000000006', 'delivery', 'Talabat', 'commission',
   25000, '2026-11-01', '2026-11-30', 'Monthly subscription 25 BHD',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-000000000007', 'delivery', 'Talabat', 'commission',
   8000, '2026-11-01', '2026-11-30', 'Promoted listing / marketing',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-000000000008', 'delivery', 'Keeta', 'commission',
   3000, '2026-11-01', '2026-11-30', 'Discount we funded',
   '22222222-2222-2222-2222-222222222222');

-- ---- no label at all -------------------------------------------------------
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, period_from, period_to,
   created_by)
VALUES
  ('e1000000-0000-0000-0000-000000000009', 'delivery', 'Jahez', 'commission',
   900, '2026-11-01', '2026-11-30',
   '22222222-2222-2222-2222-222222222222'),
  ('e1000000-0000-0000-0000-00000000000a', 'card', NULL, 'commission',
   700, '2026-11-01', '2026-11-30',
   '22222222-2222-2222-2222-222222222222');

-- ---- a payout, which is not a charge at all --------------------------------
INSERT INTO settlement_payments
  (id, channel, platform, kind, amount_fils, received_on, created_by)
VALUES ('e1000000-0000-0000-0000-00000000000b', 'card', NULL, 'payout', 24565,
        '2026-11-24', '22222222-2222-2222-2222-222222222222');
