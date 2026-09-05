-- ============================================================================
-- Rush OS — Business date on purchases
--
-- The same fix 20260723_count_waste_effective_date.sql made for counts and
-- waste, in the last path that was missing it.
--
-- A worker logs a supplier delivery; stock lands only when the OWNER approves
-- it (approvePurchase). approvePurchaseRecord stamped received_on with the
-- approval day, so a delivery that arrived on 1 Aug and was approved on 8 Aug
-- booked as an 8 Aug receipt. For the whole gap the item's weighted-average
-- cost excluded goods that were physically on the shelf, so POS deductions in
-- those days were priced wrong (and, once stock ran negative, priced at the
-- stale last_unit_cost_fils fallback).
--
-- effective_on is the date the delivery ACTUALLY arrived — the date its stock
-- and cost belong to — independent of when it was approved. POS imports
-- already do this correctly, dating their ledger rows by the import's
-- report_date.
--
-- Deliberately a NEW column rather than making received_on settable:
-- received_on is a system stamp ("when it landed in the system") and is what
-- the purchase detail page shows. Overloading one column with two meanings is
-- exactly the bug class 20260723 was written to kill.
--
-- Readers resolve the receipt date as:
--     effective_on ?? received_on ?? purchased_on
-- ============================================================================

ALTER TABLE purchases ADD COLUMN effective_on date;

COMMENT ON COLUMN purchases.effective_on IS
  'Business date the delivery arrived. Null falls back to received_on, then purchased_on.';

-- Backfill: the best evidence we have for an existing approved purchase is the
-- date it landed, or failing that the date it was ordered/invoiced. This is
-- exactly what the fallback chain would compute, materialised once so the
-- re-cost engine can filter on a single indexed column.
UPDATE purchases
   SET effective_on = COALESCE(received_on, purchased_on)
 WHERE status = 'approved'
   AND effective_on IS NULL;

-- The re-cost engine looks up "receipts for this item on or after date D".
CREATE INDEX purchases_effective_on_idx ON purchases (effective_on);

-- No RLS change: purchases keeps its existing owner/worker policies, and this
-- column carries no cost data.
