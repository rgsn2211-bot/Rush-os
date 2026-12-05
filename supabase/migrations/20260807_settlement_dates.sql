-- ============================================================================
-- Rush OS — Every settlement row gets a date a report can filter on
--
-- Three dates matter to a platform payment and they are not the same date:
--
--   sales date      when the order was taken          settlements.sales_date
--   invoice period  what the fee covers               settlement_payments.period_*
--   payment date    when the money actually moved     settlement_payments.received_on
--
-- All three were nullable, and the nulls were not rare: every one of the 187
-- recorded payouts had no period, and manually entered settlements had no sales
-- date. A null cannot be compared to a range, so those rows silently dropped
-- out of every dated report — a fee that reduces no month's profit, a
-- receivable that belongs to no month's balance.
--
-- This migration gives every existing row a date, then makes the invariant the
-- validators already enforce a database rule, so the hole cannot reopen:
--
--   * every settlement has a sales date
--   * every commission entry has an invoice period, ordered
--   * every payout has a received-on date
--
-- Backfilled dates come from `created_at` — the day the row was recorded. That
-- is not the day the money moved, and for the arrears cases it can be weeks
-- out. It is recorded here as the honest best available: the alternative is a
-- row no report can see, which is what this fixes. Rows the owner can date
-- properly should be edited; nothing here guesses.
-- ============================================================================

-- ---------- settlements: a sales date on every row --------------------------

UPDATE settlements
   SET sales_date = created_at::date
 WHERE sales_date IS NULL;

ALTER TABLE settlements
  ALTER COLUMN sales_date SET NOT NULL;

COMMENT ON COLUMN settlements.sales_date IS
  'The business date these sales were taken on. The accrual date: this is the '
  'date a dated receivable or commission report filters on, NOT the date the '
  'money arrived (received_on).';

-- ---------- settlement_payments: a window on every row ----------------------

-- A commission entry describes an invoice period. Where one end was recorded,
-- trust it for both; where neither was, anchor to the day it was entered.
UPDATE settlement_payments
   SET period_from = COALESCE(period_from, period_to, created_at::date),
       period_to   = COALESCE(period_to, period_from, created_at::date)
 WHERE kind = 'commission'
   AND (period_from IS NULL OR period_to IS NULL);

-- A reversed range would make the day-count arithmetic negative.
UPDATE settlement_payments
   SET period_from = period_to,
       period_to   = period_from
 WHERE kind = 'commission'
   AND period_to < period_from;

-- A payout is a single day: the money arrived or it did not.
UPDATE settlement_payments
   SET received_on = created_at::date
 WHERE kind = 'payout'
   AND received_on IS NULL;

-- A payout carrying an invoice period is not an error — the owner may know
-- which weeks a lump sum covered — so periods are left alone on payouts.

ALTER TABLE settlement_payments
  ADD CONSTRAINT settlement_payments_dated CHECK (
    CASE kind
      WHEN 'commission' THEN
        period_from IS NOT NULL
        AND period_to IS NOT NULL
        AND period_to >= period_from
      WHEN 'payout' THEN
        received_on IS NOT NULL
      ELSE true
    END
  );

COMMENT ON CONSTRAINT settlement_payments_dated ON settlement_payments IS
  'Every row must be datable. A commission needs the invoice period it covers '
  '(so it can be apportioned across the months it spans); a payout needs the '
  'day the money arrived. Without one the row is invisible to dated reports.';

-- Range scans: commissions by overlapping period, payouts by payment date.
CREATE INDEX settlement_payments_period_idx
  ON settlement_payments (period_from, period_to)
  WHERE kind = 'commission';

CREATE INDEX settlement_payments_received_idx
  ON settlement_payments (received_on)
  WHERE kind = 'payout';
