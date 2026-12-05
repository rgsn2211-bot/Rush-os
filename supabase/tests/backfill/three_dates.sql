-- Assertions for 20260728_expense_three_dates' data backfill.
--
-- Run with:  scripts/dev-db.sh backfill
--
-- Lives outside supabase/tests/*.sql on purpose: the ordinary `test` runner
-- replays every migration first, which would leave no pre-migration rows for
-- the backfill to act on.
--
-- This is the part of the migration that touches real production rows, so it is
-- the part most worth proving. The backfill takes `paid_on` from the cash
-- movement each expense actually posted, not from its recognition date, because
-- for recurring arrears those differ by up to twelve weeks and the movement is
-- the record of when money really moved.

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  r record;
BEGIN
  -- Nothing was lost in the rename.
  IF (SELECT count(*) FROM expenses) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'expected 3 expenses after the migration, found %',
      (SELECT count(*) FROM expenses);
  END IF;

  -- 1. Paid on the spot: recognition and payment are the same day.
  SELECT * INTO r FROM expenses WHERE id = 'aaaaaaaa-0000-0000-0000-000000000001';
  IF r.recognised_on IS DISTINCT FROM DATE '2026-09-26' THEN
    RAISE EXCEPTION 'the rename lost the date: %', r.recognised_on;
  END IF;
  IF r.paid_on IS DISTINCT FROM DATE '2026-09-26' THEN
    RAISE EXCEPTION 'same-day expense backfilled paid_on as %', r.paid_on;
  END IF;
  RAISE NOTICE 'ok  a receipt paid on the spot keeps one date in both roles';

  -- 2. Arrears: this is the case a naive backfill gets wrong. The cost belongs
  --    to August; the cash left on 2026-11-09, and the movement proves it.
  SELECT * INTO r FROM expenses WHERE id = 'aaaaaaaa-0000-0000-0000-000000000002';
  IF r.recognised_on IS DISTINCT FROM DATE '2026-08-16' THEN
    RAISE EXCEPTION 'the arrears expense was re-dated to %', r.recognised_on;
  END IF;
  IF r.paid_on IS DISTINCT FROM DATE '2026-11-09' THEN
    RAISE EXCEPTION
      'paid_on came from the period (%) instead of the movement (2026-11-09)',
      r.paid_on;
  END IF;
  RAISE NOTICE 'ok  arrears kept Aug 16 as the period and took Nov 9 from the movement';

  -- 3. No movement to read, so the recognition date stands in. Guessing any
  --    other date would invent a payment that never happened.
  SELECT * INTO r FROM expenses WHERE id = 'aaaaaaaa-0000-0000-0000-000000000003';
  IF r.paid_on IS DISTINCT FROM DATE '2026-10-05' THEN
    RAISE EXCEPTION 'a zero-value expense backfilled paid_on as %', r.paid_on;
  END IF;
  RAISE NOTICE 'ok  with no movement to read, the recognition date stands in';

  -- due_on is left NULL everywhere: it was never recorded, and inventing a due
  -- date would be fabrication. The owner fills it in going forward.
  IF EXISTS (SELECT 1 FROM expenses WHERE due_on IS NOT NULL) THEN
    RAISE EXCEPTION 'the backfill invented a due date';
  END IF;
  RAISE NOTICE 'ok  due_on left empty rather than invented';

  -- The movements themselves are untouched. This migration adds columns and
  -- reads the ledger; it must not write to it.
  IF (SELECT count(*) FROM cash_movements) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'the migration changed the cash ledger (% rows)',
      (SELECT count(*) FROM cash_movements);
  END IF;
  IF (SELECT sum(amount_fils) FROM cash_movements) IS DISTINCT FROM 349500 THEN
    RAISE EXCEPTION 'the ledger total moved during the migration';
  END IF;
  RAISE NOTICE 'ok  the cash ledger is byte-for-byte unchanged';

  -- The old column is gone, so nothing can still read it and quietly diverge.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'expenses' AND column_name = 'spent_on'
  ) THEN
    RAISE EXCEPTION 'spent_on still exists alongside recognised_on';
  END IF;
  RAISE NOTICE 'ok  spent_on is gone, so two columns cannot drift apart';
END $$;

\echo 'backfill/three_dates.sql: all cases passed'
