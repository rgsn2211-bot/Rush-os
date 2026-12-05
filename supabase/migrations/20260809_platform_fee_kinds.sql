-- ============================================================================
-- Rush OS — Typed platform fees, and the invoices they come on
--
-- The platform model could only describe ONE kind of deduction: a percentage
-- of each order plus a fixed fee per order. Real delivery platforms also
-- charge:
--
--   * a flat monthly subscription (the owner pays Talabat 25 BHD)
--   * payment processing on top of commission
--   * marketing, promoted-listing and ad fees
--   * merchant-funded discounts, where the shop funds the promotion
--
-- With nowhere to put them, those charges were recorded as delivery
-- "commission" entries. And `getProfitReport` excludes EVERY recorded delivery
-- commission entry — correctly, because the per-order commission is already
-- accrued at EOD and counting both would double it. The consequence is that
-- 236,392 fils of recorded Talabat and Beanz charges reduced profit by nothing
-- at all. Talabat retains up to 62.37% of gross; the P&L saw the configured
-- percentage.
--
-- So the exclusion stops being about the CHANNEL and becomes about the KIND:
--
--   a recorded fee reaches the P&L unless it is a per-order commission on a
--   delivery platform, where an accrual for the same money already exists.
--
-- One rule, in `src/lib/calculations/settlement-fees.ts`, with the same words.
-- ============================================================================

ALTER TABLE settlement_payments
  ADD COLUMN fee_kind text;

-- Map what the free-text labels said. The preset options were per channel:
-- card "Processing fee" / "Bank charge", delivery "Commission" / "Fixed fee",
-- BenefitPay "Fee". Anything else becomes 'other', which still reaches the
-- P&L — the safe direction, because the fault being fixed is a charge that
-- reduced nothing.
UPDATE settlement_payments
   SET fee_kind = CASE
     WHEN kind <> 'commission'                       THEN NULL
     WHEN fee_type ILIKE '%subscription%'            THEN 'subscription'
     WHEN fee_type ILIKE '%marketing%'
       OR fee_type ILIKE '%promot%'
       OR fee_type ILIKE '%advert%'
       OR fee_type ILIKE '%ads%'                     THEN 'marketing'
     WHEN fee_type ILIKE '%discount%'                THEN 'promo_funded'
     WHEN fee_type ILIKE '%processing%'
       OR fee_type ILIKE '%bank charge%'             THEN 'processing'
     WHEN fee_type ILIKE '%commission%'
       OR fee_type ILIKE '%fixed fee%'               THEN 'order_commission'
     -- The BenefitPay preset was the bare word "Fee", and card/BenefitPay have
     -- no accrual, so whatever it was it belongs in the P&L. 'processing' is
     -- the honest reading of a payment rail's fee.
     WHEN channel <> 'delivery'                      THEN 'processing'
     -- An unlabelled DELIVERY fee is the ambiguous case: it may be the
     -- per-order commission (already accrued) or one of the charges that was
     -- never visible. Left as 'order_commission', which keeps today's P&L
     -- figure exactly — this migration must not silently move a closed month.
     -- The owner re-types the ones that were really subscriptions.
     ELSE 'order_commission'
   END;

-- `fee_kind IS NOT NULL AND` is load-bearing, not belt-and-braces: without it
-- an untyped charge passes. `NULL IN (...)` evaluates to NULL, and Postgres
-- accepts a row whose CHECK is NULL — so the one case this constraint exists to
-- catch would have been the one case it let through. The backfill test caught
-- exactly that.
ALTER TABLE settlement_payments
  ADD CONSTRAINT settlement_payments_fee_kind CHECK (
    CASE kind
      WHEN 'commission' THEN fee_kind IS NOT NULL AND fee_kind IN (
        'order_commission', 'subscription', 'processing', 'marketing',
        'promo_funded', 'other')
      ELSE fee_kind IS NULL
    END
  );

COMMENT ON COLUMN settlement_payments.fee_kind IS
  'What kind of charge this is. Decides whether it reaches the P&L: every kind '
  'does, except order_commission on a delivery platform, where the per-order '
  'accrual from the EOD already carries the same money. NULL on payouts.';

COMMENT ON COLUMN settlement_payments.fee_type IS
  'The owner''s own words for the charge. Descriptive only — `fee_kind` is what '
  'reporting reads.';

CREATE INDEX settlement_payments_fee_kind_idx
  ON settlement_payments (fee_kind)
  WHERE kind = 'commission';

-- ---------- Platform invoices ------------------------------------------------
--
-- A platform's monthly statement: commission, subscription and whatever else,
-- for a period. Recording it gives the owner something to reconcile the fee
-- entries against — "Talabat billed 180.000, I have recorded 155.000, 25.000 is
-- missing" — which is the question that was unanswerable.

CREATE TABLE platform_invoices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id uuid REFERENCES delivery_platforms (id) ON DELETE SET NULL,
  -- Kept as text too, so an invoice still reads if a platform is removed, and
  -- so card / BenefitPay statements can use the same table.
  channel     text NOT NULL CHECK (channel IN ('card', 'delivery', 'benefitpay')),
  platform    text,
  period_from date NOT NULL,
  period_to   date NOT NULL,
  -- The platform's own invoice number. Advisory, like `reference` on a payment:
  -- the same statement can legitimately be re-issued.
  reference   text,
  total_fils  bigint NOT NULL CHECK (total_fils >= 0),
  note        text,
  created_by  uuid REFERENCES auth.users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (period_to >= period_from)
);

CREATE INDEX platform_invoices_period_idx
  ON platform_invoices (channel, platform, period_from, period_to);

CREATE TRIGGER platform_invoices_updated_at BEFORE UPDATE ON platform_invoices
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE platform_invoices ENABLE ROW LEVEL SECURITY;

CREATE POLICY platform_invoices_owner_all ON platform_invoices
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

-- A fee entry can say which invoice it came on. ON DELETE SET NULL, not
-- CASCADE: deleting a mistyped invoice must not delete the real charges that
-- were recorded against it.
ALTER TABLE settlement_payments
  ADD COLUMN invoice_id uuid REFERENCES platform_invoices (id) ON DELETE SET NULL;

CREATE INDEX settlement_payments_invoice_idx
  ON settlement_payments (invoice_id)
  WHERE invoice_id IS NOT NULL;

COMMENT ON COLUMN settlement_payments.invoice_id IS
  'The platform statement this charge came on, when the owner recorded one. An '
  'invoice''s pending / partial / settled state is DERIVED from the entries '
  'pointing at it, never stored: a stored status is a second copy of a sum, and '
  'a status column that disagrees with its own lines is worse than no column.';
