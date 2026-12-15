-- ============================================================================
-- count_receipt_order is owner-only, in both directions (20260820)
--
-- Run with:  scripts/dev-db.sh test
--
-- The table stores the owner's answer to "did this delivery arrive before or
-- after the shelf was counted?". That answer decides whether a delivery's
-- quantity is inside or outside a count's expected position, so it moves what
-- the count books as a loss. A worker can neither see count figures nor be
-- allowed to shift what a count measured against.
--
-- The control is stated by OMISSION in the migration: RLS is on and the only
-- policy requires `is_owner()`, so there is no permissive policy for a worker
-- to match. That is the cheapest correct thing to write and the easiest to get
-- wrong by accident later -- a future migration adding a broad policy would
-- silently open it. Hence these cases: they fail loudly if that happens.
--
-- Namespaced e0.. so nothing here depends on another file's rows.
-- ============================================================================

\set ON_ERROR_STOP on
\pset tuples_only on

CREATE OR REPLACE FUNCTION ok(p_pass boolean, p_what text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_pass THEN RAISE NOTICE 'ok  %', p_what;
  ELSE RAISE EXCEPTION 'FAIL  %', p_what; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Fixtures: an owner, a worker, one count and one purchase to point at.
-- A read returning zero rows then means "refused", not "nothing there".
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('e0000000-0000-4000-8000-00000000000a'::uuid, 'cro-owner@example.test'),
  ('e0000000-0000-4000-8000-00000000000b'::uuid, 'cro-worker@example.test')
ON CONFLICT (id) DO NOTHING;
UPDATE profiles SET role = 'owner'
  WHERE id = 'e0000000-0000-4000-8000-00000000000a'::uuid;
UPDATE profiles SET role = 'worker'
  WHERE id = 'e0000000-0000-4000-8000-00000000000b'::uuid;

DELETE FROM count_receipt_order
 WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
DELETE FROM inventory_counts
 WHERE id = 'e0300000-0000-4000-8000-000000000001'::uuid;
DELETE FROM purchases
 WHERE id = 'e0400000-0000-4000-8000-000000000001'::uuid;

INSERT INTO inventory_counts (id, status, effective_on, created_by)
VALUES ('e0300000-0000-4000-8000-000000000001'::uuid, 'approved', '2026-12-04',
        'e0000000-0000-4000-8000-00000000000b'::uuid);

INSERT INTO purchases (id, purchased_on, status, total_fils, created_by)
VALUES ('e0400000-0000-4000-8000-000000000001'::uuid, '2026-12-04', 'approved',
        17600, 'e0000000-0000-4000-8000-00000000000b'::uuid);

INSERT INTO count_receipt_order (count_id, purchase_id, arrived_after, decided_by)
VALUES ('e0300000-0000-4000-8000-000000000001'::uuid,
        'e0400000-0000-4000-8000-000000000001'::uuid, true,
        'e0000000-0000-4000-8000-00000000000a'::uuid);

-- ---------------------------------------------------------------------------
-- 1. The owner reads their own saved answer.
--    This is the case that fails if the policy or the grant overshoots.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v int;
BEGIN
  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'e0000000-0000-4000-8000-00000000000a', true);
  SELECT count(*) INTO v FROM count_receipt_order
   WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  EXECUTE 'reset role';

  PERFORM ok(v = 1, 'the owner reads a saved ordering decision (got ' || v || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 2. A worker reads nothing. The row is there; RLS is what hides it.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v int;
BEGIN
  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'e0000000-0000-4000-8000-00000000000b', true);
  SELECT count(*) INTO v FROM count_receipt_order;
  EXECUTE 'reset role';

  PERFORM ok(v = 0, 'a worker reads no ordering decision at all (got ' || v || ')');
END $t$;

-- ---------------------------------------------------------------------------
-- 3. A worker cannot record one. This is the case that matters most: inserting
--    `arrived_after` for a count would change what that count measured
--    against, which is a financial judgement a worker must not reach.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_refused boolean := false;
BEGIN
  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'e0000000-0000-4000-8000-00000000000b', true);
  BEGIN
    INSERT INTO count_receipt_order (count_id, purchase_id, arrived_after)
    VALUES ('e0300000-0000-4000-8000-000000000001'::uuid,
            'e0400000-0000-4000-8000-000000000001'::uuid, false);
  EXCEPTION WHEN insufficient_privilege OR check_violation THEN
    v_refused := true;
  END;
  EXECUTE 'reset role';

  PERFORM ok(v_refused, 'a worker cannot record an ordering decision');
END $t$;

-- ---------------------------------------------------------------------------
-- 4. A worker cannot flip an existing one either. An UPDATE that matches no
--    row under RLS reports success having changed nothing, so assert on the
--    stored value rather than on an error.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_still boolean;
BEGIN
  EXECUTE 'set local role authenticated';
  PERFORM set_config('request.jwt.claim.sub',
                     'e0000000-0000-4000-8000-00000000000b', true);
  BEGIN
    UPDATE count_receipt_order SET arrived_after = false
     WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;  -- refused outright is also a pass; case 2 proved it sees no row
  END;
  EXECUTE 'reset role';

  SELECT arrived_after INTO v_still FROM count_receipt_order
   WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v_still, 'a worker cannot flip a saved ordering decision');
END $t$;

-- ---------------------------------------------------------------------------
-- 5. One answer per (count, purchase) pair: asking again OVERWRITES rather
--    than accumulating, which is what makes "the owner answered once" a fact
--    the code can rely on instead of a list it has to reduce.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v_rows int; v_after boolean;
BEGIN
  INSERT INTO count_receipt_order (count_id, purchase_id, arrived_after, decided_by)
  VALUES ('e0300000-0000-4000-8000-000000000001'::uuid,
          'e0400000-0000-4000-8000-000000000001'::uuid, false,
          'e0000000-0000-4000-8000-00000000000a'::uuid)
  ON CONFLICT (count_id, purchase_id)
    DO UPDATE SET arrived_after = EXCLUDED.arrived_after,
                  decided_by    = EXCLUDED.decided_by,
                  decided_at    = now();

  SELECT count(*) INTO v_rows FROM count_receipt_order
   WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  SELECT arrived_after INTO v_after FROM count_receipt_order
   WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;

  PERFORM ok(v_rows = 1, 'answering again leaves one row (got ' || v_rows || ')');
  PERFORM ok(v_after = false, 'answering again overwrites the earlier answer');
END $t$;

-- ---------------------------------------------------------------------------
-- 6. Deleting the count takes its decisions with it. A decision about a count
--    that no longer exists is not a fact about anything.
-- ---------------------------------------------------------------------------
DO $t$
DECLARE v int;
BEGIN
  DELETE FROM inventory_counts
   WHERE id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  SELECT count(*) INTO v FROM count_receipt_order
   WHERE count_id = 'e0300000-0000-4000-8000-000000000001'::uuid;
  PERFORM ok(v = 0, 'deleting a count cascades to its ordering decisions');
END $t$;

-- Clean up, so a re-run starts from the same place.
DELETE FROM purchases WHERE id = 'e0400000-0000-4000-8000-000000000001'::uuid;
