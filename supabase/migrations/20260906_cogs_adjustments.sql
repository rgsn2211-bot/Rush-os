-- ============================================================================
-- Rush OS — Manual COGS adjustments
--
-- Cost of goods is derived from the usage ledger, which only sees what the
-- system was told about: POS deductions, waste and count variances. Some real
-- cost never reaches it — an invoice that turns up after the month closed, a
-- price correction from a supplier, stock used for something nobody recorded.
-- Without a way to say so, the owner's only options were to leave the month
-- understated or to fake a waste entry, which would corrupt the loss reports.
--
-- This is the same shape as balance_adjustments (20260722): the owner states a
-- figure, it is logged with a reason, it posts to the report as its own
-- labelled line, and deleting it reverses cleanly.
--
-- Deliberately VALUE-ONLY: it touches neither stock nor the usage ledger.
-- Quantities stay ledger-truth and money stays integer fils, so no business
-- rule bends. The trade-off is real and accepted — stock value and COGS can
-- drift apart by the adjusted amount — which is exactly why each entry is
-- recorded, attributable and reversible rather than folded silently into the
-- ledger numbers.
--
-- Owner-only: workers must never read cost data, and the POS manager maintains
-- the catalog but not the books.
-- ============================================================================

CREATE TABLE cogs_adjustments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Business date: which period's COGS this belongs to, not when it was typed.
  effective_on      date NOT NULL DEFAULT current_date,
  -- Signed. Positive increases COGS (cost the system missed); negative
  -- decreases it (cost it double-counted).
  amount_fils       bigint NOT NULL CHECK (amount_fils <> 0),
  -- Optional: attributes the adjustment to one item on the per-item cost
  -- report. Null means it applies to the shop as a whole.
  inventory_item_id uuid REFERENCES inventory_items (id) ON DELETE SET NULL,
  reason            text NOT NULL,
  note              text,
  created_by        uuid REFERENCES auth.users (id),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Every report filters on the business date.
CREATE INDEX cogs_adjustments_effective_on_idx
  ON cogs_adjustments (effective_on);

ALTER TABLE cogs_adjustments ENABLE ROW LEVEL SECURITY;

CREATE POLICY cogs_adjustments_owner_all ON cogs_adjustments
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());
