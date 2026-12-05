-- The expense audit trail: complete, immutable, recoverable.
--
-- Run with:  scripts/dev-db.sh test
--
-- These three words are easy to claim and were not all true. Each is checked
-- here against the real schema rather than described:
--
--   complete    — every column of the expense, its lines and its cash movement
--                 is in the snapshot, including columns added in future
--   immutable   — the rows cannot be changed or removed, by any role, and they
--                 survive the deletion of the expense they describe
--   recoverable — the expense, its lines and its movement are rebuilt from the
--                 snapshot alone and compared column by column

\set ON_ERROR_STOP on
\pset tuples_only on

-- ---- 1. complete: nothing about the expense is left out ----------------------
DO $$
DECLARE
  v_owner   uuid := '22222222-2222-2222-2222-222222222222';
  v_exp     uuid;
  v_before  jsonb;
  v_missing text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_owner, 'owner@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'owner' WHERE id = v_owner;

  -- The September shape: 99.500 BHD taken out of the till by mistake.
  INSERT INTO expenses
    (recognised_on, due_on, paid_on, method, account, total_fils, note,
     created_by)
  VALUES ('2026-09-26', '2026-09-30', '2026-09-26', 'Cash', 'register', 99500,
          'Electricity', v_owner)
  RETURNING id INTO v_exp;

  INSERT INTO expense_lines (expense_id, category, amount_fils, description)
  VALUES (v_exp, 'Utilities', 60000, 'Electricity'),
         (v_exp, 'Other', 39500, 'Standing charge');

  INSERT INTO cash_movements
    (direction, reason, amount_fils, method, occurred_on, affects_pl, account,
     source_type, source_id, created_by)
  VALUES ('out', 'Expense — Cash', 99500, 'Cash', '2026-09-26', true,
          'register', 'expense', v_exp, v_owner);

  -- Correct it: paid from the bank, not the till.
  PERFORM public.update_expense_with_movement(
    v_exp, '2026-09-26', '2026-09-30', '2026-09-26', 'Bank transfer', 'bank',
    'Electricity', 99500,
    '[{"category":"Utilities","amount_fils":99500,"description":"Electricity"}]'::jsonb,
    'Expense — Bank transfer', v_owner);

  SELECT before_json INTO v_before FROM expense_edits
   WHERE expense_id = v_exp ORDER BY edited_at DESC LIMIT 1;

  -- Every column the expenses table has must appear in the snapshot. Written as
  -- a catalogue query on purpose: a column added later is covered without this
  -- test being updated, so the trail cannot quietly stop being complete.
  SELECT string_agg(c.column_name, ', ') INTO v_missing
    FROM information_schema.columns c
   WHERE c.table_name = 'expenses' AND c.table_schema = 'public'
     AND NOT (v_before -> 'expense' ? c.column_name);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'the snapshot is missing expense columns: %', v_missing;
  END IF;

  SELECT string_agg(c.column_name, ', ') INTO v_missing
    FROM information_schema.columns c
   WHERE c.table_name = 'cash_movements' AND c.table_schema = 'public'
     AND NOT (v_before -> 'movements' -> 0 ? c.column_name);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'the snapshot is missing movement columns: %', v_missing;
  END IF;

  -- The specific facts the owner asked about, spelled out.
  IF (v_before -> 'expense' ->> 'total_fils') IS DISTINCT FROM '99500'
     OR (v_before -> 'expense' ->> 'method') IS DISTINCT FROM 'Cash'
     OR (v_before -> 'expense' ->> 'account') IS DISTINCT FROM 'register'
     OR (v_before -> 'expense' ->> 'recognised_on') IS DISTINCT FROM '2026-09-26'
     OR (v_before -> 'expense' ->> 'due_on') IS DISTINCT FROM '2026-09-30'
     OR (v_before -> 'expense' ->> 'paid_on') IS DISTINCT FROM '2026-09-26'
     OR jsonb_array_length(v_before -> 'lines') IS DISTINCT FROM 2
     OR (v_before -> 'movements' -> 0 ->> 'account') IS DISTINCT FROM 'register'
     OR (v_before -> 'movements' -> 0 ->> 'amount_fils') IS DISTINCT FROM '99500'
  THEN
    RAISE EXCEPTION 'the previous amount, dates, method or movement is wrong';
  END IF;
  RAISE NOTICE
    'ok  complete: previous amount, all three dates, method and ledger movement';
END $$;

-- ---- 2. immutable: no role can rewrite history -------------------------------
-- Runs as the database superuser, which bypasses RLS. If the trigger were the
-- only thing standing in the way and it were missing, this would succeed.
DO $$
DECLARE
  v_id uuid;
  v_ok boolean := false;
BEGIN
  SELECT id INTO v_id FROM expense_edits ORDER BY edited_at LIMIT 1;

  BEGIN
    UPDATE expense_edits SET before_json = '{}'::jsonb WHERE id = v_id;
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an audit row was rewritten';
  END IF;

  v_ok := false;
  BEGIN
    DELETE FROM expense_edits WHERE id = v_id;
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'an audit row was deleted';
  END IF;
  RAISE NOTICE 'ok  immutable: append-only even for a superuser';
END $$;

-- ---- 3. the trail survives the expense, and records its ending ---------------
DO $$
DECLARE
  v_owner uuid := '22222222-2222-2222-2222-222222222222';
  v_exp   uuid;
  v_n     int;
  v_kind  text;
BEGIN
  SELECT expense_id INTO v_exp FROM expense_edits ORDER BY edited_at LIMIT 1;

  PERFORM public.delete_expense_with_audit(v_exp, v_owner);

  IF EXISTS (SELECT 1 FROM expenses WHERE id = v_exp) THEN
    RAISE EXCEPTION 'the expense was not deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM expense_lines WHERE expense_id = v_exp) THEN
    RAISE EXCEPTION 'orphan lines survived the delete';
  END IF;
  IF EXISTS (
    SELECT 1 FROM cash_movements
     WHERE source_type = 'expense' AND source_id = v_exp
  ) THEN
    RAISE EXCEPTION 'the cash movement survived the delete';
  END IF;

  -- The history is still here. Under the old cascading foreign key every row
  -- below went with the expense.
  SELECT count(*) INTO v_n FROM expense_edits WHERE expense_id = v_exp;
  IF v_n < 2 THEN
    RAISE EXCEPTION 'the trail did not survive the delete (% rows)', v_n;
  END IF;

  SELECT kind INTO v_kind FROM expense_edits
   WHERE expense_id = v_exp ORDER BY edited_at DESC LIMIT 1;
  IF v_kind IS DISTINCT FROM 'delete' THEN
    RAISE EXCEPTION 'the delete was not recorded (last kind = %)', v_kind;
  END IF;
  RAISE NOTICE 'ok  the trail outlives the expense and records its deletion';
END $$;

-- ---- 4. recoverable: rebuild the original from the snapshot alone -------------
-- The real test of an audit trail. Nothing here reads the live tables for the
-- values — only the earliest snapshot — and the result is compared column by
-- column with what was first recorded.
DO $$
DECLARE
  v_exp     uuid;
  v_snap    jsonb;
  v_e       jsonb;
  v_restored uuid;
  v_diff    text;
BEGIN
  SELECT expense_id INTO v_exp FROM expense_edits ORDER BY edited_at LIMIT 1;
  SELECT before_json INTO v_snap FROM expense_edits
   WHERE expense_id = v_exp ORDER BY edited_at LIMIT 1;
  v_e := v_snap -> 'expense';

  INSERT INTO expenses
    (id, recognised_on, due_on, paid_on, method, account, total_fils, note,
     created_by, created_at)
  VALUES (
    (v_e ->> 'id')::uuid,
    (v_e ->> 'recognised_on')::date,
    (v_e ->> 'due_on')::date,
    (v_e ->> 'paid_on')::date,
     v_e ->> 'method',
     v_e ->> 'account',
    (v_e ->> 'total_fils')::bigint,
     v_e ->> 'note',
    (v_e ->> 'created_by')::uuid,
    (v_e ->> 'created_at')::timestamptz)
  RETURNING id INTO v_restored;

  INSERT INTO expense_lines (id, expense_id, category, amount_fils, description)
  SELECT (l ->> 'id')::uuid, v_restored, l ->> 'category',
         (l ->> 'amount_fils')::bigint, l ->> 'description'
    FROM jsonb_array_elements(v_snap -> 'lines') AS l;

  INSERT INTO cash_movements
    (id, direction, reason, amount_fils, method, occurred_on, affects_pl,
     account, source_type, source_id, created_by)
  SELECT (m ->> 'id')::uuid, m ->> 'direction', m ->> 'reason',
         (m ->> 'amount_fils')::bigint, m ->> 'method',
         (m ->> 'occurred_on')::date, (m ->> 'affects_pl')::boolean,
         m ->> 'account', m ->> 'source_type', (m ->> 'source_id')::uuid,
         (m ->> 'created_by')::uuid
    FROM jsonb_array_elements(v_snap -> 'movements') AS m;

  -- Compare what is now in the tables against the snapshot, field by field,
  -- rather than trusting the insert above.
  SELECT string_agg(k, ', ') INTO v_diff
    FROM jsonb_each_text(v_e) AS s(k, val)
    JOIN LATERAL (
      SELECT to_jsonb(e) AS live FROM expenses e WHERE e.id = v_restored
    ) AS live ON true
   WHERE k NOT IN ('updated_at')          -- set by the table's own trigger
     AND coalesce(live.live ->> k, '~null~') IS DISTINCT FROM coalesce(val, '~null~');
  IF v_diff IS NOT NULL THEN
    RAISE EXCEPTION 'the restored expense differs on: %', v_diff;
  END IF;

  IF (SELECT count(*) FROM expense_lines WHERE expense_id = v_restored)
     IS DISTINCT FROM jsonb_array_length(v_snap -> 'lines')
  THEN
    RAISE EXCEPTION 'the restored lines do not match the snapshot';
  END IF;

  IF (SELECT sum(amount_fils) FROM expense_lines WHERE expense_id = v_restored)
     IS DISTINCT FROM (v_e ->> 'total_fils')::bigint
  THEN
    RAISE EXCEPTION 'the restored lines do not sum to the restored total';
  END IF;

  IF (SELECT count(*) FROM cash_movements
       WHERE source_type = 'expense' AND source_id = v_restored
         AND account = v_snap -> 'movements' -> 0 ->> 'account'
         AND amount_fils = (v_snap -> 'movements' -> 0 ->> 'amount_fils')::bigint)
     IS DISTINCT FROM 1
  THEN
    RAISE EXCEPTION 'the restored movement is not on the original account';
  END IF;

  RAISE NOTICE
    'ok  recoverable: expense, lines and movement rebuilt from the snapshot';
END $$;

-- ---- 5. a worker cannot read or write the trail ------------------------------
-- Financial history is owner-only. The POS manager has no Money access at all.
DO $$
DECLARE
  v_worker uuid := '11111111-1111-1111-1111-111111111111';
  v_n      int;
  v_ok     boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (v_worker, 'worker@example.test')
  ON CONFLICT (id) DO NOTHING;
  UPDATE profiles SET role = 'worker' WHERE id = v_worker;

  PERFORM set_config('request.jwt.claim.sub', v_worker::text, true);
  EXECUTE 'set local role authenticated';

  SELECT count(*) INTO v_n FROM expense_edits;
  IF v_n IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'a worker can read % audit rows', v_n;
  END IF;

  BEGIN
    INSERT INTO expense_edits
      (expense_id, edited_by, kind, before_json, after_json)
    VALUES (gen_random_uuid(), v_worker, 'edit', '{}'::jsonb, '{}'::jsonb);
  EXCEPTION WHEN OTHERS THEN
    v_ok := true;
  END;

  EXECUTE 'set local role none';
  IF NOT v_ok THEN
    RAISE EXCEPTION 'a worker wrote an audit row';
  END IF;
  RAISE NOTICE 'ok  the trail is owner-only, for reading and for writing';
END $$;

\echo 'expense_audit.sql: all cases passed'
