-- ============================================================================
-- Rush OS — inventory_cost_history: how each item's average cost got where it is
-- ============================================================================
--
-- Nothing records this today. The weighted-average cost is DERIVED on read as
-- `stock_value_fils / stock_base_qty`, and every writer mutates those two
-- columns in place, so an item's average has no history at all: there is no way
-- to see which purchase moved it, by how much, or what it was before.
--
-- That is why the audit could identify four unit-conversion and data-entry
-- errors only by re-deriving averages from purchase lines — and why three items
-- have averages that are IMPOSSIBLE from their purchases alone (Vanila Powder
-- at 6.5375 against a highest-ever purchase of 6.1000; LowFat Milk 0.4787
-- against 0.4125; cling film 385.667 against 366.667). Those came from
-- `reconcileCount` revaluing stock in place, which leaves no trace whatsoever.
--
-- One row per stock movement, written in the same breath as the movement:
--   * qty_delta / value_delta  — what this event changed
--   * qty_after / value_after  — the position it left behind
--   * avg_after                — the average that position implies
--
-- `qty_before` and `value_before` are deliberately NOT stored: they are the
-- previous row's `*_after`, and storing both invites the two to disagree. The
-- breakdown panel reads rows in order and shows "average before" from the row
-- before, so the running average always reconciles or visibly does not.
--
-- Negative `qty_after` is allowed: stock genuinely goes negative (POS sales and
-- waste consume past zero and raise an alert), and a ledger that could not
-- represent the real position would be useless for finding out why.
-- ============================================================================

CREATE TABLE inventory_cost_history (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  /*
   * Insertion order, and the ONLY order the chain may be read in.
   *
   * Not `created_at`: inside one transaction `now()` is the transaction's start
   * time, so a reversal and its replacement — which must be written together —
   * get the SAME timestamp, and the order would fall through to a random uuid.
   * The panel's running average would then appear broken at exactly the moment
   * atomicity was added. (Caught by a test, not by review.)
   *
   * Not `occurred_on` either: that is the BUSINESS date, and a backdated
   * movement (a count of last month's shelves, booked to last month) records
   * the position as it stood when it was APPLIED. Sorting by business date
   * would put its `qty_after` before movements it already includes.
   *
   * So: business date is an attribute, insertion order is the chain. A
   * backdated row therefore shows visibly out of date order, which is
   * informative rather than wrong.
   */
  seq               bigserial NOT NULL,
  inventory_item_id uuid NOT NULL REFERENCES inventory_items (id) ON DELETE CASCADE,

  -- The BUSINESS date of the movement, not when the row was written: a count of
  -- last month's shelves books to last month (see effective_on on counts and
  -- waste), and a POS import to its report date.
  occurred_on       date NOT NULL,

  /*
   * What moved the stock.
   *
   * 'purchase'         stock landed from a receipt (the rows the breakdown is for)
   * 'purchase_reverse' a purchase was voided or edited, taking its stock back
   * 'count'            a physical count reconciled on-hand (and REVALUED it)
   * 'waste'            an approved waste consumed stock
   * 'pos_import'       recipe deductions from a Sales-By-Item import
   * 'opening'          the position before this ledger existed (backfill only)
   */
  source_type       text NOT NULL CHECK (source_type IN (
                      'purchase', 'purchase_reverse', 'count', 'waste',
                      'pos_import', 'opening')),
  -- The record that caused it. Null only for 'opening', which has no record.
  source_id         uuid,

  -- Signed change. Positive = stock in, negative = stock out.
  qty_delta         numeric NOT NULL,
  value_delta       bigint  NOT NULL,

  -- The position this movement left. Both may be negative.
  qty_after         numeric NOT NULL,
  value_after       bigint  NOT NULL,
  /*
   * The weighted average after the movement, in fils per base unit.
   *
   * Stored rather than derived because `qty_after` can be zero (and then the
   * average is not a quotient at all) and because this is the figure the owner
   * is being shown — it must not silently change if the derivation does.
   * numeric: a unit cost is routinely a fraction of a fil (milk at 0.54
   * fils/ml), and rounding it here would be a large relative error.
   */
  avg_after         numeric,

  /*
   * Per-purchase-unit cost as entered, for the breakdown's "converted cost per
   * base unit" column. Purchases only; null elsewhere.
   */
  unit_cost_fils    numeric,
  note              text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- The panel reads one item in `seq` order, which is already total — so a paged
-- read is safe without a further tiebreaker (see paged.ts).
CREATE INDEX inventory_cost_history_item_idx
  ON inventory_cost_history (inventory_item_id, seq);
CREATE INDEX inventory_cost_history_source_idx
  ON inventory_cost_history (source_type, source_id);

ALTER TABLE inventory_cost_history ENABLE ROW LEVEL SECURITY;

-- Same audience as the usage ledger: the owner, and the POS Manager who may see
-- cost data. Workers get NO policy — cost is owner data (CLAUDE.md).
CREATE POLICY inventory_cost_history_owner_all ON inventory_cost_history
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

CREATE POLICY inventory_cost_history_pos_manager_all ON inventory_cost_history
  FOR ALL USING (is_pos_manager()) WITH CHECK (is_pos_manager());

-- A worker's submissions (waste, counts) move stock, and the movement has to be
-- recorded when it is approved — but approval is an owner action, so no worker
-- policy is needed. Receiving stock as a worker does NOT move stock (it waits
-- for approval), so there is nothing for a worker to write here either.

COMMENT ON TABLE inventory_cost_history IS
  'One row per stock movement: what it changed, the position it left, and the '
  'weighted average that position implies. The audit trail behind each item''s '
  'cost, which did not exist while stock_value_fils was only ever overwritten.';

-- ----------------------------------------------------------------------------
-- Backfill: what is honestly reconstructible, and nothing more
-- ----------------------------------------------------------------------------
--
-- Purchases and consumption can be replayed from `purchase_items` and
-- `inventory_usage`. What CANNOT be replayed is `reconcileCount`, which revalued
-- stock in place without recording the value it wrote — the very gap that makes
-- three items' averages impossible to explain. So the backfill does not pretend
-- to a running position: it writes each movement's own delta, leaves
-- qty_after/value_after/avg_after NULL where they are not knowable, and marks
-- the starting position 'opening'.
--
-- A NULL avg_after is the honest answer and the panel labels those rows
-- "pre-history". Computing one would mean inventing the figure the audit was
-- unable to derive.

ALTER TABLE inventory_cost_history
  ALTER COLUMN qty_after   DROP NOT NULL,
  ALTER COLUMN value_after DROP NOT NULL;

COMMENT ON COLUMN inventory_cost_history.qty_after IS
  'Position after the movement. NULL only on backfilled rows, where the running '
  'position is not reconstructible because counts revalued stock in place.';

-- 1. Every received purchase line, as a 'purchase' movement on its receipt date.
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, unit_cost_fils, note)
SELECT
  pi.inventory_item_id,
  coalesce(p.received_on, p.purchased_on),
  'purchase',
  p.id,
  pi.base_qty,
  pi.line_total_fils,
  pi.unit_cost_fils,
  'backfilled from purchase_items'
FROM purchase_items pi
JOIN purchases p ON p.id = pi.purchase_id
WHERE p.status = 'approved';

-- 2. Every consumption already in the usage ledger, aggregated per item per
--    source: the ledger holds one row per product per item, and the stock
--    movement they share is their sum.
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, note)
SELECT
  u.inventory_item_id,
  u.occurred_on,
  u.source_type,
  u.source_id,
  -SUM(u.qty_base),
  -SUM(u.cogs_fils),
  'backfilled from inventory_usage'
FROM inventory_usage u
GROUP BY u.inventory_item_id, u.occurred_on, u.source_type, u.source_id;

-- 3. The gap between those movements and the position actually on the books,
--    as one 'opening' row per item. This is where seeded opening stock and
--    every count revaluation ended up — unexplained by construction, which is
--    the point: it is the size of what this ledger exists to stop losing.
INSERT INTO inventory_cost_history
  (inventory_item_id, occurred_on, source_type, source_id, qty_delta,
   value_delta, qty_after, value_after, avg_after, note)
SELECT
  i.id,
  -- Dated before any recorded movement so it sorts first in the panel.
  coalesce((SELECT min(h.occurred_on) - 1
              FROM inventory_cost_history h
             WHERE h.inventory_item_id = i.id),
           i.created_at::date),
  'opening',
  NULL,
  i.stock_base_qty - coalesce(m.qty_delta, 0),
  i.stock_value_fils - coalesce(m.value_delta, 0),
  NULL, NULL, NULL,
  'opening position and any count revaluation — not reconstructible'
FROM inventory_items i
LEFT JOIN (
  SELECT inventory_item_id,
         sum(qty_delta)   AS qty_delta,
         sum(value_delta) AS value_delta
    FROM inventory_cost_history
   GROUP BY inventory_item_id
) m ON m.inventory_item_id = i.id
WHERE i.stock_base_qty - coalesce(m.qty_delta, 0) <> 0
   OR i.stock_value_fils - coalesce(m.value_delta, 0) <> 0;

-- ----------------------------------------------------------------------------
-- Put the backfilled rows in business-date order
-- ----------------------------------------------------------------------------
--
-- The three INSERTs above ran in dependency order, not chronological order —
-- the 'opening' row has to be computed from the others, so it was written last
-- and would otherwise sort last. `seq` is the chain's order, so it has to be
-- corrected before anything reads it. Live rows written from here on get their
-- order from insertion, which is the order they happened in.

WITH ordered AS (
  SELECT id,
         row_number() OVER (
           ORDER BY inventory_item_id, occurred_on, source_type, id
         ) AS n
    FROM inventory_cost_history
)
UPDATE inventory_cost_history h
   SET seq = ordered.n
  FROM ordered
 WHERE ordered.id = h.id;

-- Keep the sequence ahead of the renumbered rows, or the first live insert
-- collides with a backfilled seq and the chain interleaves wrongly.
SELECT setval(
  pg_get_serial_sequence('inventory_cost_history', 'seq'),
  coalesce((SELECT max(seq) FROM inventory_cost_history), 0) + 1,
  false
);
