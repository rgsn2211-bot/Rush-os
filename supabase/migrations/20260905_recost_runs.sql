-- ============================================================================
-- Rush OS — Re-cost run audit
--
-- Re-costing rewrites history: it corrects inventory_usage.cogs_fils for past
-- days, which moves COGS, Losses and net profit in months the owner may have
-- already looked at. For a money system that has to leave a trail, so every
-- run is recorded here — including runs that changed nothing.
--
-- The table is also load-bearing, not just decorative. There are no
-- transactions in this codebase (services do sequential awaits), so a crash
-- part-way through a run leaves the ledger and the item's stock value out of
-- step. The replay reconstructs its starting point as
--     opening = current − Σ receipts + Σ consumption
-- which assumes those two agree — so a naive retry after a half-finished run
-- would compute a WRONG opening and quietly make things worse.
--
-- Writing the row BEFORE any mutation, with the opening state on it, removes
-- that hazard: a retry for an item with a 'running' or 'failed' row replays
-- from the stored opening instead of re-deriving one.
--
-- Owner-only: this is cost data, which workers must never read.
-- ============================================================================

CREATE TABLE recost_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inventory_item_id  uuid NOT NULL REFERENCES inventory_items (id) ON DELETE CASCADE,
  -- Replay covers every event on or after this business date.
  from_date          date NOT NULL,
  -- The reconstructed state the replay started from. Kept so an interrupted
  -- run can be resumed safely.
  opening_base_qty   numeric NOT NULL,
  opening_value_fils numeric NOT NULL,
  -- Ledger rows whose cost actually changed. 0 on a re-run of a corrected item.
  rows_touched       integer NOT NULL DEFAULT 0,
  status             text NOT NULL DEFAULT 'running'
                       CHECK (status IN ('running', 'completed', 'failed')),
  -- What triggered it: a purchase approval/edit, or the owner's button.
  trigger_source     text,
  trigger_id         uuid,
  failure_reason     text,
  triggered_by       uuid REFERENCES auth.users (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz
);

-- "Is there an unfinished run for this item?" — checked before every run.
CREATE INDEX recost_runs_open_idx
  ON recost_runs (inventory_item_id, status);

ALTER TABLE recost_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY recost_runs_owner_all ON recost_runs
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());
