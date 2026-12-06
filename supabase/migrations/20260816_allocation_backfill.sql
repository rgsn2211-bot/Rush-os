-- ============================================================================
-- Rush OS — A previewable, re-runnable allocation pass
--
-- `20260810` made a receipt retire the days it paid for, and it ALSO ends with
-- a `DO $backfill$` block that replays every existing payout and every fee
-- additional to the accrual through `allocate_settlement_payment`, oldest
-- first. So the 177 historical payouts in this database are allocated by that
-- migration, inside its own transaction, the moment it is applied.
--
-- I claimed in the pre-deployment review that no backfill existed and that
-- receivables would stay wrong until a separate pass was approved. That was
-- wrong: I had read the function definitions and not the end of the file.
--
-- What `20260810` does not give, and this migration does:
--
--   * a PREVIEW. Its backfill runs unconditionally as part of the schema push,
--     reports a single NOTICE, and offers nothing to inspect beforehand. The
--     owner asked to see what the allocation would do before it did it, and on
--     a reconstruction — nobody recorded which days a lump sum covered — that
--     is a reasonable thing to insist on.
--   * a MONEY GUARD. Allocation must never credit the bank a second time, and
--     the review treated that as the main risk of the whole operation. Here it
--     is asserted rather than reasoned about.
--   * RE-RUNNABILITY. `allocate_settlement_payment` raises on a payment that
--     is already allocated, so `20260810`'s block cannot be run again. Any
--     payout recorded between now and the deploy — on the old code, which does
--     not allocate — would stay unallocated with no way to place it.
--   * an inspectable per-payment PLAN, so an unplaced remainder is a row the
--     owner can look at rather than a number in a log line.
--
-- It is therefore both the verification tool for what `20260810` is about to
-- do, and the means of finishing the job afterwards.
--
-- ---------------------------------------------------------------------------
-- The property that makes this safe to run
-- ---------------------------------------------------------------------------
-- An allocation moves no money. `allocate_settlement_payment` writes
-- `settlement_allocations` and `settlements.retired_fils`, and contains no
-- reference to `cash_movements` anywhere in its body. The bank cash-in was
-- posted when the payout was first recorded, by `recordPayout`, and in the live
-- database all 177 payouts already have exactly one movement each, totalling
-- the same 4,666,062 fils as the payouts themselves.
--
-- So a backfill cannot double-credit the bank. That is structural rather than
-- hopeful, but it is also the single worst thing that could go wrong, so the
-- runner ASSERTS it: it counts and sums `cash_movements` before and after and
-- aborts the whole pass if either moved by a fil. The test proves that
-- assertion fires, by making a movement appear mid-pass.
--
-- ---------------------------------------------------------------------------
-- Preview is the apply, rolled back
-- ---------------------------------------------------------------------------
-- A preview computed by a second implementation of FIFO is a preview that can
-- disagree with what it is previewing. This one runs the REAL allocation inside
-- a subtransaction and then raises a private error to roll it back, catching it
-- so the collected report survives — a plpgsql local variable is not undone by
-- a subtransaction rollback, only database state is.
--
-- The result: preview and apply execute the same loop over the same function
-- and cannot drift. The only difference between them is one boolean.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. What one payment's allocation did
-- ---------------------------------------------------------------------------

CREATE TYPE settlement_allocation_plan AS (
  payment_id      uuid,
  channel         text,
  platform        text,
  kind            text,
  fee_kind        text,
  as_of           date,
  amount_fils     bigint,
  allocated_fils  bigint,
  -- Money this payment could not place against any outstanding day. Nearly
  -- always zero. When it is not, an accrual is missing, the payment is a
  -- duplicate, or the platform paid ahead — and it is reported, never absorbed.
  unplaced_fils   bigint,
  days_retired    integer,
  -- True for a delivery per-order commission: the accrual is already net of it,
  -- so it retires nothing BY DESIGN and is not a failure to allocate.
  already_netted  boolean
);

COMMENT ON TYPE settlement_allocation_plan IS
  'One row per settlement payment considered by the allocation backfill: what '
  'it placed, what it could not place, and how many accrued days it retired.';

-- ---------------------------------------------------------------------------
-- 2. The runner — one body, two modes
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER, so RLS applies: only an owner can retire anything, and the
-- `settlement_allocations` policy is what stops a worker running this at all.

CREATE OR REPLACE FUNCTION run_settlement_allocation_backfill(
  p_commit   boolean,
  p_actor    uuid DEFAULT NULL,
  -- Optional scope, so the owner can take one channel at a time, look at what
  -- it did, and only then do the next. NULL means every channel / every
  -- platform; a platform name narrows to it exactly.
  p_channel  text DEFAULT NULL,
  p_platform text DEFAULT NULL
) RETURNS SETOF settlement_allocation_plan
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_plan     settlement_allocation_plan[] := '{}';
  v_item     settlement_allocation_plan;
  v_row      record;
  v_allocated bigint;
  v_days      integer;
  v_mv_n_before   bigint;
  v_mv_sum_before bigint;
  v_mv_n_after    bigint;
  v_mv_sum_after  bigint;
BEGIN
  SELECT count(*), COALESCE(sum(amount_fils), 0)
    INTO v_mv_n_before, v_mv_sum_before
  FROM cash_movements;

  BEGIN
    -- Oldest first, grouped the way the ledger groups: a receivable clears in
    -- the order it was incurred. Within a channel and platform the payment's
    -- own date orders it; `id` breaks a same-day tie so a re-run of the preview
    -- produces byte-identical output.
    FOR v_row IN
      SELECT sp.id,
             sp.channel,
             sp.platform,
             sp.kind,
             sp.fee_kind,
             COALESCE(sp.received_on, sp.period_to, sp.created_at::date) AS as_of,
             sp.amount_fils,
             (sp.kind = 'commission'
              AND NOT fee_is_additional_to_accrual(sp.channel, sp.fee_kind))
               AS already_netted
      FROM settlement_payments sp
      WHERE NOT EXISTS (
        SELECT 1 FROM settlement_allocations a
        WHERE a.settlement_payment_id = sp.id
      )
        AND (p_channel  IS NULL OR sp.channel  = p_channel)
        AND (p_platform IS NULL OR sp.platform = p_platform)
      ORDER BY sp.channel,
               sp.platform NULLS FIRST,
               COALESCE(sp.received_on, sp.period_to, sp.created_at::date),
               sp.id
    LOOP
      PERFORM allocate_settlement_payment(v_row.id, NULL, p_actor);

      -- What it placed is read back out of the allocation ledger, NOT inferred
      -- from the function's return value. `allocate_settlement_payment` returns
      -- the UNPLACED remainder, and for a charge the accrual already nets off it
      -- returns 0 while placing nothing at all — so `amount - returned` would
      -- have reported the whole charge as allocated. The first run of the
      -- idempotency case caught exactly that: a second pass appeared to place
      -- 4,000 more fils while `retired_fils` had not moved a fil.
      SELECT count(*), COALESCE(sum(amount_fils), 0)
        INTO v_days, v_allocated
      FROM settlement_allocations
      WHERE settlement_payment_id = v_row.id;

      v_item := ROW(
        v_row.id, v_row.channel, v_row.platform, v_row.kind, v_row.fee_kind,
        v_row.as_of, v_row.amount_fils,
        v_allocated,
        -- A netted charge is not "unplaced": it was never money owed to the
        -- shop, so reporting it as money that fitted nowhere would read as a
        -- discrepancy to chase.
        CASE WHEN v_row.already_netted THEN 0
             ELSE v_row.amount_fils - v_allocated END,
        v_days,
        v_row.already_netted
      )::settlement_allocation_plan;

      v_plan := v_plan || v_item;
    END LOOP;

    -- The guard. Allocation must not have moved a single fil of money.
    SELECT count(*), COALESCE(sum(amount_fils), 0)
      INTO v_mv_n_after, v_mv_sum_after
    FROM cash_movements;

    IF v_mv_n_after <> v_mv_n_before OR v_mv_sum_after <> v_mv_sum_before THEN
      RAISE EXCEPTION
        'Allocation backfill changed the cash ledger: % rows / % fils before, '
        '% rows / % fils after. Allocation retires a receivable; it never '
        'moves money. Nothing has been committed.',
        v_mv_n_before, v_mv_sum_before, v_mv_n_after, v_mv_sum_after;
    END IF;

    IF NOT p_commit THEN
      -- Private signal. Rolls back everything this block wrote; `v_plan` is a
      -- local variable and survives, which is what makes the preview exact.
      RAISE EXCEPTION 'allocation backfill preview' USING ERRCODE = 'RB001';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'RB001' THEN
      NULL;
  END;

  RETURN QUERY SELECT * FROM unnest(v_plan);
END $$;

COMMENT ON FUNCTION run_settlement_allocation_backfill(boolean, uuid, text, text) IS
  'Allocate every settlement payment that has no allocation rows yet, oldest '
  'first, optionally scoped to one channel or platform. p_commit false previews '
  'by running the real allocation and rolling it back, so preview and apply '
  'cannot drift. Aborts if the cash ledger changes. Idempotent: a payment that '
  'already has allocations is skipped, so a second run places nothing.';

REVOKE EXECUTE ON FUNCTION public.run_settlement_allocation_backfill(boolean, uuid, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.run_settlement_allocation_backfill(boolean, uuid, text, text)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. What is actually still owed
-- ---------------------------------------------------------------------------
-- The headline "still owed" has been accrued − received, which OVERSTATES the
-- receivable by every fee the provider kept: card and BenefitPay accrue GROSS,
-- so a processing fee is part of what retires the day, not money still coming.
-- Delivery accrues NET, so its per-order commission is already inside
-- `expected_fils` and retires nothing — counting it again would understate.
--
-- `fee_is_additional_to_accrual` is the same rule the P&L uses, which is why
-- this summary and the profit report cannot disagree about a fee.

CREATE OR REPLACE FUNCTION settlement_receivable_summary()
RETURNS TABLE (
  channel          text,
  accrued_fils     bigint,
  retired_fils     bigint,
  outstanding_fils bigint,
  unplaced_payments_fils bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  -- Two different facts, kept in two columns on purpose.
  --
  -- `outstanding` is what the platforms still owe: accrued minus retired, and
  -- nothing else. An earlier version subtracted the payments that had not been
  -- allocated yet, on the reasoning that the money had arrived even if it was
  -- unmatched. That reads correctly only while the whole ledger is unallocated;
  -- once a pass has run, a payment that could not be placed got subtracted from
  -- a receivable it had nothing to do with, and the staging rehearsal showed
  -- card reporting 120,891 outstanding when 175,205 was genuinely unretired.
  --
  -- `unplaced_payments` is the opposite problem and belongs beside it, not
  -- inside it: money that arrived which no accrued day was waiting for. It is
  -- a discrepancy to investigate — a missing accrual, a duplicated receipt, or
  -- a platform paying ahead — not a reduction in what you are owed.
  WITH acc AS (
    SELECT s.channel,
           SUM(s.expected_fils)::bigint AS accrued,
           SUM(s.retired_fils)::bigint  AS retired
    FROM settlements s
    GROUP BY s.channel
  ),
  unplaced AS (
    SELECT sp.channel,
           SUM(sp.amount_fils - COALESCE(al.placed, 0))::bigint AS unplaced
    FROM settlement_payments sp
    LEFT JOIN (
      SELECT settlement_payment_id, SUM(amount_fils)::bigint AS placed
      FROM settlement_allocations GROUP BY settlement_payment_id
    ) al ON al.settlement_payment_id = sp.id
    -- Only money that was MEANT to retire a day. A delivery per-order
    -- commission is already inside `expected_fils`, so it is not unplaced.
    WHERE sp.kind = 'payout'
       OR fee_is_additional_to_accrual(sp.channel, sp.fee_kind)
    GROUP BY sp.channel
  )
  SELECT a.channel,
         a.accrued,
         a.retired,
         (a.accrued - a.retired)::bigint,
         COALESCE(u.unplaced, 0)
  FROM acc a
  LEFT JOIN unplaced u ON u.channel = a.channel
  ORDER BY a.channel;
$$;

COMMENT ON FUNCTION settlement_receivable_summary() IS
  'Per channel: accrued, retired, what is still owed (accrued - retired), and '
  'separately any money that arrived which no accrued day was waiting for. A '
  'fee the provider kept retires the day it was kept from, so it reduces what '
  'is owed rather than counting as money still coming.';

REVOKE EXECUTE ON FUNCTION public.settlement_receivable_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.settlement_receivable_summary() TO authenticated;
