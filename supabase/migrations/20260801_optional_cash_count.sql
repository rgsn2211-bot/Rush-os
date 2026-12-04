-- ============================================================================
-- Rush OS — a till that was not counted is NULL, not zero
-- ============================================================================
--
-- `cash_counted_fils` was NOT NULL DEFAULT 0, so "I did not count the drawer"
-- and "I counted the drawer and it was empty" were stored as the same thing.
--
-- They are not the same thing, and the data says so. 33 of 125 days recorded 0.
-- On 31 of them there were no cash sales at all — counting an empty till is a
-- real answer on a day with no cash trading. Those 31 days alone generated
-- +1,246.133 BHD of "variance", which was never a shortage or an overage; it
-- was the absence of a measurement being subtracted from an expectation.
--
-- After this migration:
--   cash_counted_fils IS NULL     nothing was counted; no variance, no effect
--   cash_counted_fils = 0         the till was counted and was empty
--
-- `cash_variance_fils` becomes nullable for the same reason: a day with no
-- count has no variance. A real zero variance stays 0.
--
-- No existing row is reinterpreted. The 33 zero-count days keep their zeros
-- until the owner decides, day by day, which were counted and which were not —
-- that decision is A2 of the remediation plan and needs the owner, not a
-- migration. Guessing on their behalf is how the problem started.

ALTER TABLE daily_closings
  ALTER COLUMN cash_counted_fils DROP DEFAULT,
  ALTER COLUMN cash_counted_fils DROP NOT NULL,
  ALTER COLUMN cash_variance_fils DROP DEFAULT,
  ALTER COLUMN cash_variance_fils DROP NOT NULL;

COMMENT ON COLUMN daily_closings.cash_counted_fils IS
  'Physical cash counted in the drawer. NULL means it was not counted, which '
  'is not the same as 0 (counted and empty).';

COMMENT ON COLUMN daily_closings.cash_variance_fils IS
  'counted - expected, or NULL when nothing was counted. Reporting only: a '
  'variance never posts to the ledger on its own. Only an explicitly approved '
  'reconciliation does that.';

-- The two must agree: a variance without a count is a number with nothing
-- behind it, which is exactly what the 33 zero days produced.
ALTER TABLE daily_closings
  DROP CONSTRAINT IF EXISTS daily_closings_variance_needs_count;
ALTER TABLE daily_closings
  ADD CONSTRAINT daily_closings_variance_needs_count CHECK (
    (cash_counted_fils IS NULL AND cash_variance_fils IS NULL)
    OR (cash_counted_fils IS NOT NULL AND cash_variance_fils IS NOT NULL)
  );
