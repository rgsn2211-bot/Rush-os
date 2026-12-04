-- A drawer that was not counted is NULL, not zero (B2-6).
--
-- Run with:  scripts/dev-db.sh test

\set ON_ERROR_STOP on
\pset tuples_only on

DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_id    uuid;
  v_ok    boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;

  -- ---- 1. a closing can be stored with no count at all ---------------------
  INSERT INTO daily_closings
    (report_date, cash_sales_fils, gross_sales_fils, cash_counted_fils,
     cash_expected_fils, cash_variance_fils, created_by)
  VALUES ('2026-09-20', 20000, 20000, NULL, 20000, NULL, v_owner)
  RETURNING id INTO v_id;

  IF (SELECT cash_counted_fils FROM daily_closings WHERE id = v_id) IS NOT NULL
  THEN
    RAISE EXCEPTION 'a null count did not stay null';
  END IF;
  RAISE NOTICE 'ok  a day can close with the drawer uncounted';

  -- ---- 2. a genuine zero count is kept as zero -----------------------------
  -- 31 of the 33 zero-count days had no cash sales either: counting an empty
  -- till is a real answer and must stay distinguishable from case 1.
  INSERT INTO daily_closings
    (report_date, cash_sales_fils, gross_sales_fils, cash_counted_fils,
     cash_expected_fils, cash_variance_fils, created_by)
  VALUES ('2026-09-21', 0, 0, 0, 0, 0, v_owner);

  IF (SELECT cash_counted_fils FROM daily_closings
       WHERE report_date = '2026-09-21') IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a real zero count was not kept as zero';
  END IF;
  RAISE NOTICE 'ok  a counted-and-empty till is still recorded as 0';

  -- ---- 3. a variance cannot exist without a count --------------------------
  BEGIN
    INSERT INTO daily_closings
      (report_date, cash_sales_fils, gross_sales_fils, cash_counted_fils,
       cash_expected_fils, cash_variance_fils, created_by)
    VALUES ('2026-09-22', 20000, 20000, NULL, 20000, -20000, v_owner);
    RAISE EXCEPTION 'a variance was stored with no count behind it';
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'the variance-needs-count constraint is not enforced';
  END IF;
  RAISE NOTICE 'ok  a variance without a count is refused';

  -- ---- 4. and a count cannot exist without a variance ----------------------
  v_ok := false;
  BEGIN
    INSERT INTO daily_closings
      (report_date, cash_sales_fils, gross_sales_fils, cash_counted_fils,
       cash_expected_fils, cash_variance_fils, created_by)
    VALUES ('2026-09-23', 20000, 20000, 19000, 20000, NULL, v_owner);
    RAISE EXCEPTION 'a count was stored with no variance';
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'the constraint allows a count with a null variance';
  END IF;
  RAISE NOTICE 'ok  the count and the variance must agree about existing';

  -- ---- 5. a negative count is still refused --------------------------------
  -- The original CHECK (>= 0) survives dropping NOT NULL.
  v_ok := false;
  BEGIN
    INSERT INTO daily_closings
      (report_date, cash_sales_fils, gross_sales_fils, cash_counted_fils,
       cash_expected_fils, cash_variance_fils, created_by)
    VALUES ('2026-09-24', 0, 0, -500, 0, -500, v_owner);
    RAISE EXCEPTION 'a negative drawer count was accepted';
  EXCEPTION WHEN check_violation THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'the non-negative count check was lost';
  END IF;
  RAISE NOTICE 'ok  a negative count is still impossible';

  -- ---- 6. nothing was reinterpreted ----------------------------------------
  -- The migration must not have turned existing zeros into nulls. Which of the
  -- 33 zero-count days were really uncounted is the owner's decision (A2), and
  -- a migration guessing on their behalf is how this started.
  IF EXISTS (SELECT 1 FROM daily_closings WHERE cash_counted_fils IS NULL
              AND report_date < '2026-09-20') THEN
    RAISE EXCEPTION 'the migration nulled existing counts';
  END IF;
  RAISE NOTICE 'ok  existing zero counts were left exactly as they were';
END $$;

\echo 'optional_cash_count.sql: all cases passed'
