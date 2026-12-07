-- B4-1 — a payout retires the days it paid for.
--
-- THE PROBLEM
--
-- 560 of 561 settlements say `pending`. Over 4.9 million fils of the 5.56
-- million accrued has actually arrived; the rows do not know it.
--
-- The cause is two parallel mechanisms for the same event. Accruals were to be
-- retired one day at a time through `confirmSettlement` / `reconcileSettlements`
-- — but no screen has ever called either; both routes are reachable only by
-- hand-written HTTP. What the owner actually uses is the pooled ledger: a
-- `settlement_payments` payout row per bank credit, because platforms pay in
-- lump sums covering many days. Those rows never touched `settlements`.
--
-- So the channel totals were right (the ledger nets received and kept off the
-- pooled accrual) while every individual day was wrong. The owner could see
-- "Talabat owes 16.186" but not WHICH days were unpaid, which is the only form
-- of the figure you can act on: Jahez has owed 10.385 across nine days since
-- 2026-07-13 and nothing distinguishes those nine days from the paid ones.
-- `recompute_platform_commission`'s pending-only guard also protected nothing,
-- since every day qualified.
--
-- THE FIX
--
-- One mechanism. A receipt is a `settlement_payments` row — as it already is —
-- and it ALLOCATES itself against outstanding days, oldest first, splitting the
-- last day it reaches. The allocation rows are the receivable ledger: what is
-- outstanding on a day is `expected_fils` minus what has been allocated to it.
-- The per-day pooled figures stop being two claims that can disagree.
--
-- `reconcileSettlements` and `confirmSettlement` are deleted with their routes.
-- Keeping an unreachable second way to retire an accrual is how the two claims
-- came to disagree in the first place.
--
-- A note on `settlement_reconcile` cash movements, which the roadmap flagged as
-- untraceable for carrying no `source_id`: production holds **zero** of them.
-- The path that would create one was never used, and it is being removed, so
-- there is nothing to retrofit a source onto. Said plainly rather than fixed
-- invisibly.

-- ---------------------------------------------------------------------------
-- 1. `actual_fils` becomes `retired_fils`
-- ---------------------------------------------------------------------------
-- A rename, not a new column beside it. `actual_fils` meant "what arrived for
-- this day", written only by the confirm path that is going away; the new
-- figure is "how much of this day has been retired", which includes a fee the
-- provider kept out of what it owed. Those are different quantities and two
-- columns both meaning "received" is the drift this remediation keeps meeting
-- (`fee_fils` serving accrual and receipt; `spent_on` versus the movement
-- date). Renaming makes the compiler find every reader.

ALTER TABLE settlements DROP CONSTRAINT IF EXISTS settlements_actual_fils_check;
ALTER TABLE settlements RENAME COLUMN actual_fils TO retired_fils;
UPDATE settlements SET retired_fils = 0 WHERE retired_fils IS NULL;
ALTER TABLE settlements
  ALTER COLUMN retired_fils SET DEFAULT 0,
  ALTER COLUMN retired_fils SET NOT NULL,
  ADD CONSTRAINT settlements_retired_fils_check CHECK (retired_fils >= 0);

-- The status CHECK that enforces "status agrees with the sum it describes"
-- lives at the END of this file, after the backfill. It cannot be installed
-- here: between the rename and the backfill, `retired_fils` still holds the old
-- `actual_fils` value, which is a different quantity, and on real data one row
-- already disagrees. See section 7.

COMMENT ON COLUMN settlements.retired_fils IS
  'Sum of settlement_allocations for this day: cash received plus any fee the '
  'provider kept out of what it owed. Maintained only by '
  'allocate_settlement_payment / unallocate_settlement_payment.';

-- ---------------------------------------------------------------------------
-- 2. The allocation ledger
-- ---------------------------------------------------------------------------

CREATE TABLE settlement_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_payment_id uuid NOT NULL
    REFERENCES settlement_payments (id) ON DELETE CASCADE,
  settlement_id uuid NOT NULL REFERENCES settlements (id) ON DELETE CASCADE,
  amount_fils bigint NOT NULL CHECK (amount_fils > 0),
  created_by uuid REFERENCES auth.users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One receipt retires a given day once. A second tranche for the same day
  -- comes from a different receipt, which is what actually happens.
  UNIQUE (settlement_payment_id, settlement_id)
);

CREATE INDEX settlement_allocations_payment_idx
  ON settlement_allocations (settlement_payment_id);
CREATE INDEX settlement_allocations_settlement_idx
  ON settlement_allocations (settlement_id);

ALTER TABLE settlement_allocations ENABLE ROW LEVEL SECURITY;

CREATE POLICY settlement_allocations_owner_all ON settlement_allocations
  FOR ALL USING (is_owner()) WITH CHECK (is_owner());

COMMENT ON TABLE settlement_allocations IS
  'Which receipt retired which accrued day, and by how much. The receivable '
  'ledger: outstanding on a day = settlements.expected_fils - retired_fils.';

-- ---------------------------------------------------------------------------
-- 3. Which charges retire a receivable
-- ---------------------------------------------------------------------------
-- The same question B4-2 asked of the P&L, and deliberately the same answer:
-- is this charge ADDITIONAL to what the accrual already nets off?
--
--   * A delivery per-order commission is not. `expected_fils` for a delivery
--     day is already net of it, so allocating it would retire the day twice.
--   * A card or BenefitPay processing fee is. Those channels accrue GROSS, so
--     the processor's cut is part of what retires the day.
--   * A subscription, marketing fee or funded discount is, on any channel. The
--     platform kept it out of the money it owed.
--   * An untyped charge is treated as not additional. The receivable then looks
--     larger than it is, which is the safe direction: the owner chases it and
--     finds out. Guessing the other way is how Keeta and Beanz booked no
--     commission at all.
--
-- `src/lib/calculations/settlement-fees.ts` holds the identical rule for the
-- P&L. One fact, two uses, two implementations that a test pins together —
-- as with platform_rate_on / rateOn in B4-3.

CREATE OR REPLACE FUNCTION fee_is_additional_to_accrual(
  p_channel text,
  p_fee_kind text
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_fee_kind IS NOT NULL
     AND NOT (p_channel = 'delivery' AND p_fee_kind = 'order_commission');
$$;

-- ---------------------------------------------------------------------------
-- 4. Allocate a receipt
-- ---------------------------------------------------------------------------
-- Returns the amount it could NOT place. A non-zero remainder means money
-- arrived that no accrued day was waiting for: an accrual is missing, a payout
-- was entered twice, or the platform paid ahead. It is surfaced, never
-- swallowed — the clamp that hid exactly this is what B4-4 removed from the
-- cash-flow projection.
--
-- SECURITY INVOKER: RLS still applies, so a non-owner cannot retire anything.

CREATE OR REPLACE FUNCTION allocate_settlement_payment(
  p_payment_id uuid,
  p_settlement_ids uuid[] DEFAULT NULL,
  p_actor uuid DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_channel     text;
  v_platform    text;
  v_kind        text;
  v_fee_kind    text;
  v_amount      bigint;
  v_as_of       date;
  v_remaining   bigint;
  v_take        bigint;
  v_existing    integer;
  v_row         record;
BEGIN
  SELECT channel, platform, kind, fee_kind, amount_fils,
         COALESCE(received_on, period_to)
    INTO v_channel, v_platform, v_kind, v_fee_kind, v_amount, v_as_of
  FROM settlement_payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement entry % not found', p_payment_id;
  END IF;

  SELECT count(*) INTO v_existing
  FROM settlement_allocations WHERE settlement_payment_id = p_payment_id;
  IF v_existing > 0 THEN
    RAISE EXCEPTION 'This receipt has already been allocated; unallocate it first';
  END IF;

  -- A commission that the accrual already nets off retires nothing. Not an
  -- error: it is a real entry the owner wanted recorded, it just does not move
  -- the receivable.
  IF v_kind = 'commission'
     AND NOT fee_is_additional_to_accrual(v_channel, v_fee_kind) THEN
    RETURN 0;
  END IF;

  v_remaining := v_amount;

  -- Oldest day first. A receivable clears in the order it was incurred, and
  -- FIFO is the only rule that does not need to invent a correspondence
  -- between a lump sum and the days inside it. The platform is matched exactly,
  -- NULL included, so allocation follows the same (channel, platform) grouping
  -- the owner sees in the ledger.
  --
  -- Automatic matching never reaches past the receipt's own date: you cannot be
  -- paid for sales that have not happened, and letting a payout run forward
  -- would quietly absorb money that no accrued day was waiting for — which is
  -- the discrepancy the remainder exists to show. When the owner names the days
  -- explicitly, their choice is honoured and the cap does not apply.
  FOR v_row IN
    SELECT id, expected_fils, retired_fils
    FROM settlements
    WHERE channel = v_channel
      AND platform IS NOT DISTINCT FROM v_platform
      AND status = 'pending'
      AND retired_fils < expected_fils
      AND (p_settlement_ids IS NULL OR id = ANY (p_settlement_ids))
      AND (p_settlement_ids IS NOT NULL OR v_as_of IS NULL
           OR sales_date <= v_as_of)
    ORDER BY sales_date, id
    FOR UPDATE
  LOOP
    EXIT WHEN v_remaining <= 0;

    v_take := LEAST(v_row.expected_fils - v_row.retired_fils, v_remaining);

    INSERT INTO settlement_allocations
      (settlement_payment_id, settlement_id, amount_fils, created_by)
    VALUES (p_payment_id, v_row.id, v_take, p_actor);

    UPDATE settlements
    SET retired_fils = retired_fils + v_take,
        status = CASE
          WHEN retired_fils + v_take >= expected_fils THEN 'received'
          ELSE 'pending'
        END,
        -- Dated by the receipt that finished it off, not by today.
        received_on = CASE
          WHEN retired_fils + v_take >= expected_fils
            THEN COALESCE(v_as_of, settlements.received_on)
          ELSE settlements.received_on
        END
    WHERE id = v_row.id;

    v_remaining := v_remaining - v_take;
  END LOOP;

  RETURN v_remaining;
END $$;

REVOKE EXECUTE ON FUNCTION public.allocate_settlement_payment(uuid, uuid[], uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.allocate_settlement_payment(uuid, uuid[], uuid)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 5. Undo an allocation
-- ---------------------------------------------------------------------------
-- Deleting the payment would cascade the allocation rows away and leave
-- `retired_fils` overstating what arrived, with the status CHECK unable to see
-- it because nothing updated the row. So un-retiring is explicit.

CREATE OR REPLACE FUNCTION unallocate_settlement_payment(
  p_payment_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_row   record;
  v_count integer := 0;
BEGIN
  FOR v_row IN
    SELECT a.id, a.settlement_id, a.amount_fils
    FROM settlement_allocations a
    JOIN settlements s ON s.id = a.settlement_id
    WHERE a.settlement_payment_id = p_payment_id
    FOR UPDATE OF s, a
  LOOP
    UPDATE settlements
    SET retired_fils = retired_fils - v_row.amount_fils,
        -- Another receipt may also have covered this day, so it only drops back
        -- to pending once what is left no longer covers it.
        status = CASE
          WHEN retired_fils - v_row.amount_fils >= expected_fils THEN 'received'
          ELSE 'pending'
        END,
        received_on = CASE
          WHEN retired_fils - v_row.amount_fils >= expected_fils
            THEN settlements.received_on
          ELSE NULL
        END
    WHERE id = v_row.settlement_id;

    DELETE FROM settlement_allocations WHERE id = v_row.id;
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;

REVOKE EXECUTE ON FUNCTION public.unallocate_settlement_payment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.unallocate_settlement_payment(uuid)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. Deleting a receipt, atomically (B0)
-- ---------------------------------------------------------------------------
-- Three steps that must not split: un-retire the days, reverse the bank
-- cash-in, delete the entry. Half of this leaves either money in the bank that
-- no record explains, or days marked received with nothing behind them.

CREATE OR REPLACE FUNCTION delete_settlement_payment(
  p_payment_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_kind text;
BEGIN
  SELECT kind INTO v_kind
  FROM settlement_payments WHERE id = p_payment_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement entry % not found', p_payment_id;
  END IF;

  PERFORM unallocate_settlement_payment(p_payment_id);

  IF v_kind = 'payout' THEN
    DELETE FROM cash_movements
    WHERE source_type = 'settlement_payout' AND source_id = p_payment_id;
  END IF;

  DELETE FROM settlement_payments WHERE id = p_payment_id;
END $$;

REVOKE EXECUTE ON FUNCTION public.delete_settlement_payment(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_settlement_payment(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. Deleting an accrued day
-- ---------------------------------------------------------------------------
-- `removeSettlement` deleted the row and left its bank cash-in behind. It now
-- refuses a day money has been allocated to — the receipt is the record to
-- correct, not the accrual — and reverses the legacy per-settlement movement
-- the retired confirm path used to post.

CREATE OR REPLACE FUNCTION delete_settlement(
  p_settlement_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_allocated bigint;
BEGIN
  PERFORM 1 FROM settlements WHERE id = p_settlement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Settlement % not found', p_settlement_id;
  END IF;

  SELECT COALESCE(sum(amount_fils), 0) INTO v_allocated
  FROM settlement_allocations WHERE settlement_id = p_settlement_id;

  IF v_allocated > 0 THEN
    RAISE EXCEPTION
      'Money has been allocated to this day; delete the receipt instead';
  END IF;

  DELETE FROM cash_movements
  WHERE source_type = 'settlement' AND source_id = p_settlement_id;

  DELETE FROM settlements WHERE id = p_settlement_id;
END $$;

REVOKE EXECUTE ON FUNCTION public.delete_settlement(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_settlement(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 8. Backfill: retire the days the money already paid for
-- ---------------------------------------------------------------------------
-- Without this the feature does nothing for the five months of history that
-- motivated it: 4.9 million fils arrived against days that would all still
-- read `pending`.
--
-- Every receipt is replayed in the order it happened — a payout on the day it
-- arrived, a charge at the end of its invoice period — each allocated FIFO
-- against whatever was outstanding at that point. That is a reconstruction, not
-- a record: nobody wrote down which days a lump sum covered. It is the only
-- rule available that invents no amounts, moves no money, and leaves the
-- channel totals exactly as they were.
--
-- What it does NOT do: it posts no cash movement, changes no amount, and
-- touches no payment row. Only `settlements.retired_fils`, `status` and
-- `received_on` move, and only in the direction the receipts already imply.

-- Before replaying anything: put every day back to nothing-retired, so the
-- allocation ledger is the ONLY thing that says a receivable has been settled.
--
-- This is not tidying. `retired_fils` arrives here holding the old
-- `actual_fils`, written by the confirm-received path, and the receipts being
-- replayed below are `settlement_payments` rows written by the payout path. On
-- this shop's real data those two paths were both used for the same money:
--
--   settlements   2026-07-01 card  expected 42,700  actual_fils 39,997
--   payments      2026-07-01 card  payout           amount     39,997
--
-- Allocating the payment while the day already carried 39,997 would have
-- retired that receipt twice -- once where the confirm path put it, once
-- wherever FIFO placed the payout. The day would have looked settled and some
-- other day would have looked settled too, on one receipt.
--
-- It also cannot be allocated correctly without the reset: the allocator only
-- considers days that are `pending`, so a day left `received` is skipped and
-- its payment lands on a different day entirely.
--
-- What the reset does NOT do: it moves no money, deletes no payment, and
-- changes no amount. Every figure it clears is recomputed from the receipts
-- themselves in the loop below, and `expected_fils` -- what was accrued -- is
-- never touched. A day that really was settled is settled again by its own
-- receipt; a day that was not comes out pending, which is what it is.
--
-- `received_on` is cleared with it. It is set again by the receipt that
-- finishes a day off, and a `received_on` sitting on a day that is pending
-- again would be the same two-sources-of-truth problem in miniature.
UPDATE settlements
SET retired_fils = 0,
    status       = 'pending',
    received_on  = NULL
WHERE retired_fils <> 0 OR status <> 'pending' OR received_on IS NOT NULL;

DO $backfill$
DECLARE
  v_row       record;
  v_remainder bigint;
  v_placed    integer := 0;
  v_left      bigint := 0;
  v_reset     integer;
BEGIN
  FOR v_row IN
    SELECT id
    FROM settlement_payments
    WHERE kind = 'payout'
       OR fee_is_additional_to_accrual(channel, fee_kind)
    ORDER BY COALESCE(received_on, period_to, created_at::date), created_at, id
  LOOP
    v_remainder := allocate_settlement_payment(v_row.id, NULL, NULL);
    v_placed := v_placed + 1;
    v_left := v_left + v_remainder;
  END LOOP;

  SELECT count(*) INTO v_reset FROM settlements WHERE status = 'received';

  RAISE NOTICE 'settlement allocations: replayed % receipts, % fils unplaced, '
               '% days now fully retired',
    v_placed, v_left, v_reset;
END $backfill$;

-- ---------------------------------------------------------------------------
-- 9. The invariant, installed last
-- ---------------------------------------------------------------------------
-- The stored status must agree with the sum it describes.
--
-- B4-2 argued a status should be DERIVED rather than stored, and derived the
-- invoice one. This one stays stored: `settlements.status` is indexed, read by
-- the accrual recompute and the closing-edit guard, and a receivable is walked
-- far more often than it is written. The answer to "a stored status is a second
-- copy of a sum" is not to derive it here but to make the database refuse to
-- let the two disagree — which a CHECK can do and a derived column cannot
-- advertise. Written as two one-directional implications: a CASE whose result
-- can be NULL is accepted by Postgres, as `settlement_payments_fee_kind` found
-- out.
--
-- `expected_fils = 0` is carved out of the pending side. None exist today, but
-- a zero accrual owes nothing, so it can never satisfy `retired < expected`,
-- and a constraint that makes an INSERT impossible is a worse bug than the one
-- it prevents.
--
-- WHY IT IS DOWN HERE AND NOT UP THERE, where it reads more naturally: it was
-- up there, and it failed on this shop's real data at the first attempt. A
-- CHECK is validated against every existing row the moment it is added, and
-- between the rename in section 1 and the backfill above, `retired_fils` holds
-- a figure from the old confirm-received path that the new definition does not
-- fit. The constraint was right and its position was wrong. Adding it here
-- means it is checked against values this migration computed, and from then on
-- against every write.
ALTER TABLE settlements
  ADD CONSTRAINT settlements_status_matches_retired CHECK (
    (status <> 'received' OR retired_fils >= expected_fils)
    AND
    (status <> 'pending' OR retired_fils < expected_fils OR expected_fils = 0)
  );

-- And a one-off assertion that the reset plus replay left the two ledgers
-- agreeing to the fil. If `settlements.retired_fils` and the sum of
-- `settlement_allocations` ever part company, every receivable figure in the
-- application is wrong, and this is the one moment in the schema's life when
-- both sides are computed from scratch and can be compared cheaply.
DO $agree$
DECLARE
  v_bad integer;
  v_sum bigint;
  v_all bigint;
BEGIN
  SELECT count(*) INTO v_bad
  FROM settlements s
  WHERE s.retired_fils <> COALESCE(
    (SELECT sum(a.amount_fils) FROM settlement_allocations a
      WHERE a.settlement_id = s.id), 0);

  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'After the backfill, % settlement(s) disagree with their allocation '
      'rows. retired_fils must equal the sum of settlement_allocations for '
      'the day.', v_bad;
  END IF;

  SELECT COALESCE(sum(retired_fils), 0) INTO v_sum FROM settlements;
  SELECT COALESCE(sum(amount_fils), 0)  INTO v_all FROM settlement_allocations;
  RAISE NOTICE 'retired total % fils, allocation ledger % fils — agreed',
    v_sum, v_all;
END $agree$;
