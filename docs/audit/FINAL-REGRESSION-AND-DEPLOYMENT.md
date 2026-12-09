# Rush OS — final pre-deployment regression check, and the deployment runbook

**Run:** 2026-12-08 · **Branch:** `claude/modest-einstein-2pusn2` · **Head:** `47716a7`
**Pull request:** [rgsn2211-bot/Rush-os#20](https://github.com/rgsn2211-bot/Rush-os/pull/20)
**Pending migration:** `20260819_atomic_count_approval.sql`, and nothing else.

This is a regression check, not another audit and not a development phase. The
question it answers is narrow: **does the inventory work move any financial
figure that was already correct?** It uses the testing infrastructure that
already exists — `scripts/staging.sh`, `scripts/dev-db.sh`,
`supabase/post-migration-figures.sql`, `supabase/staging-verify.sql`,
`supabase/tests/`, and the branch's own test suites.

**Nothing in this document changed production.** No migration was applied, no
record modified, nothing merged, nothing deployed. Every production figure
below came from a read-only `SELECT`.

---

## The answer

**No regression.** Every financial figure is identical before and after the
migration on identical data, and no financial calculation module in the
codebase was touched.

| Evidence | Result |
|---|---|
| Financial fingerprint, before vs after `20260819`, identical data | **229 lines, zero differences** |
| Pre-existing calculation modules changed | **0 of 20** |
| Pre-existing services and repositories changed | **7 of 59** — all count, purchase-receipt or waste |
| Financial report routes changed | **0** |
| Migrations that rewrite history | **0** (the one pending migration is function-only) |
| SQL assertions against a real Postgres engine | **308 in 22 files**, all pass |
| Unit tests | **786 in 75 files**, all pass |
| Staging verification checks on a production-shaped database | **35**, all pass |
| Production net profit, 1 Aug – 3 Dec, recomputed independently | **Matches the audited benchmark to the fil** (figure in the owner's audit records, not in this repo) |

---

## How it was checked

### The instrument

`supabase/post-migration-figures.sql` already existed for exactly this purpose —
"run against a migrated copy of production before the live window, and against
production after it; the two must agree" — but it was referenced nowhere and
covered eight areas. It now covers seventeen sections spanning all eleven areas
you named, and it is wired into the script that runs everything else:

```bash
scripts/staging.sh figures
```

```bash
scripts/staging.sh regression
```

`figures` prints the fingerprint and is read-only, so it is safe against
production and that is its intended use after a deployment. `regression` is the
gate: it builds a production-shaped database standing where production stands,
takes the fingerprint, applies the pending migration, takes it again, and
**diffs**. An empty diff is the pass. It exits non-zero and prints the diff if
anything moved.

Every figure is recomputed from the tables in SQL rather than read out of the
application, so that agreeing with the application is evidence and not a
tautology. The P&L's fee rule, for instance, is deliberately inlined rather than
calling `feeReachesPl` from `src/lib/calculations/settlement-fees.ts`.

### The gate can actually fail

A check that cannot detect a difference proves nothing, so that was tested. One
expense of 1,234 fils inserted into the staging database moved **8 lines** of
the fingerprint: the expense count and total, the P&L row, the duplicate-
protection row count, and the table row count — and net profit moved by exactly
−1,234 fils. The zero-diff result above is therefore meaningful.

---

## The eleven areas

| # | Area | How it was verified | Result |
|---|---|---|---|
| 1 | **Revenue, COGS, expenses, P&L** | Fingerprint §1, §2, §3, §7, recomputed from `daily_closings`, `inventory_usage` and `expenses`; compared before/after | **Identical.** Production's independently recomputed net profit for 1 Aug – 3 Dec matches the audited benchmark exactly, to the fil |
| 2 | **Fixed-cost restatements, weighted-average costing** | Fingerprint §10, §11: the `inventory_cost_history` chain's last row per item against the live position, and the running average against `value_after / qty_after` | **Identical.** In production the chain reconciles to the fil: valuation equals the sum of all `value_delta`, difference **0**. `cost-restatement.ts` and `costing.ts` are byte-identical to the branch base |
| 3 | **Register cash, bank balances, cash movements** | Fingerprint §4, every movement ever, per account | **Identical.** Register and bank both reconcile to the sum of their movements. The balances themselves move with trading, so the runbook captures them fresh rather than against a stored figure |
| 4 | **Card, BenefitPay and delivery settlement allocations** | Fingerprint §5, §6, §13: accrued vs retired vs outstanding per channel, unplaced receipts, allocated vs retired, duplicate allocations | **Identical.** In production allocated equals retired on all three channels, with **0** duplicate allocations and **0** days retired beyond what they accrued |
| 5 | **Delivery commissions, subscriptions and other fees, no double counting** | Fingerprint §12 lists every fee by channel and kind with its P&L treatment, beside the delivery accrual it must not be counted twice against | **Identical.** Production keeps the other-fee total and the delivery accrual apart; a delivery `order_commission` is inside the accrual and is excluded by rule |
| 6 | **Outstanding supplier payments and liabilities** | Fingerprint §9: unpaid approved purchases per supplier, plus every paid purchase matched one-to-one against its cash movement | **Identical.** Every paid purchase matches its cash movement one-to-one; the outstanding total is captured fresh at deployment time |
| 7 | **Purchase and expense corrections** | Fingerprint §14: `expense_edits` by kind, and purchases where the receipt date differs from the order date, paid before received, or paid with no method | **Identical.** The audit trail's size cannot shrink unnoticed; a correction that erased its own record would show as a smaller number |
| 8 | **Transaction dates and period locking** | Fingerprint §15: the current lock, and rows dated inside a locked period per table | **Identical.** Production has **no period lock set** — an observation, not a regression; the feature works, nothing has been locked yet |
| 9 | **Pagination and complete historical retrieval** | Fingerprint §8 computes the same COGS capped at 1,000 rows and in full; `staging.sh cap-check` proves it through real PostgREST | **Identical, and still load-bearing.** On production's data a 1,000-row read sees **none** of the window's COGS at all, because the first 1,000 rows by date all fall before 1 August — `inventory_usage` is an order of magnitude past the cap |
| 10 | **Duplicate transaction protection** | Fingerprint §16 plus the six partial unique indexes; `staging-verify.sql` checks 177 payouts against 177 bank movements | **Identical.** One each, none duplicated; a genuine repeat of the same amount on the same day is still allowed |
| 11 | **Accounting permissions and atomic transactions** | 308 SQL assertions in 22 files under a real engine — RLS under real role switches, the transaction itself, rollback, retry, status gates, row locks; plus `staging-verify.sql` on RLS coverage, `SECURITY DEFINER` search paths, anonymous access and the worker views | **Identical.** Including the new `function_privileges.sql`, which drives a real count approval and correction as role `authenticated` with an owner's JWT claim |

---

## What the code can and cannot touch

The fingerprint proves the *migration* moves nothing. The other half is the code
update, and the strongest statement available is also the simplest one.

**All twenty pre-existing financial calculation modules are byte-identical to
the branch base (`05445b7`):**

`cash-bridge` · `channel-profit` · `cogs-coverage` · `consumption` ·
`cost-history` · `cost-restatement` · `costing` · `currency` · `data-quality` ·
`delivery-rates` · `drawer` · `fee-apportionment` · `owner-capital` ·
`payables` · `payment-accounts` · `reconciliation` · `settlement-fees` ·
`stock-cover` · `trend` · `usage-mix`

Revenue, COGS, expenses, the P&L, costing, restatement, settlement fees,
payables, reconciliation, the cash bridge, the drawer, fee apportionment, owner
capital and delivery rates are all computed by code this branch does not change.

**Fifty-two of fifty-nine pre-existing services and repositories are unchanged.**
The seven that changed are `services/inventory-count`, `services/purchases`,
`services/waste`, `repositories/inventory-counts`,
`repositories/inventory-cost-history`, `repositories/purchases` and
`repositories/waste`. No financial report route changed; the seven changed
routes are all count, inventory, purchase, review or waste.

**No migration rewrites history.** The branch adds exactly one migration,
`20260819`, which is five `CREATE OR REPLACE FUNCTION` statements and their
grants — no table, column, constraint, index or data change. It also edits
`20260805`, which is already applied in production; that edit is **comment-only**
and contains no executable change, verified line by line.

**Fix B changes one line in `approvePurchase`**: `today()` becomes
`existing.purchase.purchasedOn`. It affects the purchase being approved now.
There is no `UPDATE` over history and no backfill — by design, which is why the
six historical counts still have to be re-run separately. Date resolution for
existing rows happens at **read time**, through a join from
`inventory_cost_history.source_id` to `purchases.purchased_on`, so no stored row
is ever rewritten.

**Three pre-existing test files were modified**, and each for a stated reason:
`waste-count-control.test.ts` for Fix D's soft delete of a removed count record
(the "stock keeps the adjustment" assertion is preserved), and
`closing_approval.sql` and `purchase_edit.sql` for the function-privilege
invariant corrected earlier in this branch. No test was weakened to accommodate
a changed number.

---

## Expected future inventory adjustments vs unintended regressions

You asked for these kept apart, and the distinction is the one that matters when
you run the post-deployment checks. **The first list is the work succeeding. The
second list is the only thing that should stop a deployment.**

### Expected — these will differ, deliberately, and only going forward

1. **A count approved after the deploy books a different variance** than the old
   code would have. This is the fix: the count is measured against the position
   its own business date held, not against today's on-hand. Approval order no
   longer changes the quantity.
2. **A purchase approved after the deploy dates its stock on the receipt date**,
   so its `inventory_cost_history.occurred_on` is the day the goods arrived
   rather than the day the owner clicked approve.
3. **Future COGS and losses therefore attribute to different dates** than the
   old code would have chosen. Totals over a long window converge; a single
   month may differ, correctly.
4. **Editing or re-running an existing count moves that count's figures** —
   `editCount` and `reconcileCount` revert and re-apply. This only happens when
   you ask for it, and the review page previews the money first.
5. **"Remove record" is now a soft delete**, so the `inventory_counts` row count
   stops shrinking when a record is removed. Reports exclude it either way.
6. **The historical correction of the six affected counts will move July
   through December** once approved. It is a separate operation, previewed
   first, and is **not** part of this deployment.
7. **Four items sit at negative stock** in production. That is by design —
   POS deductions and waste no longer clamp at on-hand — and is not changed by
   this work.

### Unintended — a regression, and a reason to stop

1. Any change to **revenue, expenses, cash balances, settlements, allocations,
   fees or supplier liabilities** for a period already closed.
2. Any change to **net profit for 1 Aug – 3 Dec**, which must read the same
   before and after, and must equal the audited benchmark in the owner's own
   records.
3. Any change to **inventory valuation or the cost-history chain** when no count
   has been approved or corrected — and in particular the chain and the live
   position disagreeing, which must stay at a difference of **0**.
4. Any **duplicate allocation or duplicate bank movement** appearing.
5. Any **drop in a row count** of a financial or audit table.
6. A **count approval or correction failing**, which would mean the migration
   and the deployment are not in step.

---

## Production baseline — captured at deployment time, never stored here

**No production figures are recorded in this repository.** The owner's audit
reports carry them and are deliberately kept outside git (`.gitignore`, and
`CLAUDE.md` under "Where things are"); so is the before/after baseline the
runbook produces on the deploying machine.

`supabase/post-migration-figures.sql` is the instrument: run it before the
migration and again after, and diff the two outputs. It recomputes everything
below from the tables, so the baseline is reproduced on demand rather than
trusted from a file that ages.

Capture these, in this order. The comparison is **before against after**, so the
values never need to leave the machine they are read on.

### Closed window — 1 Aug – 3 Dec 2026. These must not move at all.

Approved closings · revenue (net sales, from EOD) · COGS (POS +
complimentary) · losses (waste + count) · expenses · delivery fees accrued ·
other fees reaching the P&L · other P&L cash movements · **net profit**.

Net profit is the single figure to check by eye as well as by diff. Compare it
against the benchmark in your own audit records — it was recomputed
independently in SQL and matched to the fil.

### All-time balances — these move with trading, so capture them fresh

Register · bank · inventory valuation · cost-history chain sum · **chain vs
valuation difference, which must be 0** · items at negative stock · supplier
liabilities outstanding · supplier purchases paid · accrued / retired /
outstanding for each of card, BenefitPay and delivery · **duplicate
allocations, which must be 0** · **days retired beyond accrual, which must be
0** · period locked through.

The three "must be 0" figures are invariants, not readings: they are the same
before and after on any healthy database, so they are the ones worth asserting
rather than merely recording.

### Row counts

`scripts/deploy/verify-restore.sql` prints the row count, column count and
money-column sum for all nineteen financial and audit tables, and is the same
instrument used to verify the backup. **No count may fall.**

---

# Deployment runbook

Five stages. Nothing here runs without your word, and stage 0 is the only one
that can be done ahead of time.

## Stage 0 — before the window (no downtime)

1. **Confirm every column the new functions write already exists.** Verified
   read-only on 2026-12-08: all of `inventory_count_items`
   (`excluded_at`, `excluded_by`, `excluded_kept_stock`, `value_fils`, …),
   `inventory_counts` (`effective_on`, `notes`, `reviewed_by`, `reviewed_at`)
   and `inventory_usage` (`usage_class`, `occurred_on`, `qty_base`,
   `cogs_fils`) are present. Nothing to do unless production has changed since.
2. **Clear the review queue.** Approve or reject everything pending, so no
   worker submission is in flight during the window.
3. **Price and approve the two 4 December zero-cost purchases**
   (`9b4f0b48`, `222b2534`) if you intend to — they must be settled **before**
   any historical count re-run, not during this deployment.
4. **Decide who is on call** for the restore decision if stage 4 fails.

## Stage 1 — fresh production backup (blocking)

Take this immediately before the window, not days earlier.

1. **Confirm or enable point-in-time recovery** in the Supabase dashboard. If
   your plan does not have PITR, the dumps below are the only rollback, so they
   are not optional.

2. **Schema and data dump:**

```bash
supabase db dump --db-url "$PROD_DB_URL" -f rush-prod-$(date +%Y%m%d-%H%M).sql
```

3. **Data-only dump, so a schema mistake is separately recoverable:**

```bash
supabase db dump --db-url "$PROD_DB_URL" --data-only -f rush-prod-data-$(date +%Y%m%d-%H%M).sql
```

4. **Prove the backup restores before relying on it.** One command, and it
   fails rather than reports: every table in the production manifest must have
   its own `COPY` block, every table's row count must match production
   exactly, the dump must carry `pg_dump`'s completion marker, and only then
   is it restored into a throwaway database and put through the verification
   suite. A row count that matches is **not** on its own treated as a pass —
   a dump can hold every row and still be missing two dozen foreign keys (the
   reason is in the function's own comment), which is why the restored
   database is then exercised rather than merely counted.

```bash
scripts/staging.sh restore-check --dump rush-prod-data-$(date +%Y%m%d-%H%M).sql
```

   **On Windows, follow `scripts/deploy/README-windows.md` instead** — steps 2
   and 3 there are this stage, done with the PostgreSQL 17 client tools and
   the session pooler, with the same refusal to infer health from row counts.

5. **Take the fresh financial baseline.** Read-only, safe against production:

```bash
scripts/staging.sh figures --db-url "$PROD_DB_URL" --from 2026-08-01 --to 2026-12-03 > baseline-before.txt
```

   Keep `baseline-before.txt`. Stage 4 diffs against it.

## Stage 2 — apply migration `20260819`, and only that

1. **Put the app in maintenance** so nothing is submitted mid-window.

2. **Confirm no session is mid-EOD and no count is mid-approval.**

3. **Confirm the pending set is exactly one migration** before pushing:

```bash
supabase migration list --db-url "$PROD_DB_URL"
```

   Everything through `20260818_worker_view_grants` must show as applied, and
   `20260819_atomic_count_approval` must be the only one that does not.
   **If anything else appears as pending, stop** — this runbook assumed one
   migration and the regression check was run against that assumption.

4. **Apply it:**

```bash
supabase db push --db-url "$PROD_DB_URL"
```

5. **Confirm the five functions exist and are all callable.** All five must
   read `t`. A single `f` means count approval will fail with "permission
   denied for function" — the entry points are caller-rights, not
   `SECURITY DEFINER`, so Postgres checks `EXECUTE` on each nested call against
   the caller:

```bash
psql "$PROD_DB_URL" -c "SELECT proname, has_function_privilege('authenticated', oid, 'EXECUTE') AS callable FROM pg_proc WHERE proname IN ('apply_count_approval','apply_count_edit','revert_count_stock','check_count_guard','apply_count_plan_lines') ORDER BY proname"
```

## Stage 3 — merge and deploy

The order matters: **the migration is already in, so the code can safely
follow.** Code without the migration fails loudly on a missing function; the
migration without the code is simply unused.

1. **Merge the pull request** — [rgsn2211-bot/Rush-os#20](https://github.com/rgsn2211-bot/Rush-os/pull/20) — into `main`.

2. **Let Vercel build and deploy `main`.** Wait for the deployment to report
   **Ready**. Do not lift maintenance yet.

3. **Regenerate types against production** now that the schema matches, and
   commit the result if it differs:

```bash
npm run db:types
```

## Stage 4 — post-deployment financial verification

Run this **before** lifting maintenance.

1. **Take the fingerprint again and diff it:**

```bash
scripts/staging.sh figures --db-url "$PROD_DB_URL" --from 2026-08-01 --to 2026-12-03 > baseline-after.txt
```

```bash
diff baseline-before.txt baseline-after.txt
```

   **An empty diff is the pass.** The migration adds functions and touches no
   data, so there is nothing legitimate for it to change.

2. **Check the headline figure by eye** regardless: net profit for
   1 Aug – 3 Dec must match the benchmark in your audit records.

3. **Confirm the chain still reconciles:** inventory valuation and the
   cost-history chain sum must be equal, difference **0**.

4. **Open the most recent approved stock count.** Its lines, its values and its
   total must read exactly as they did before. `20260819` changes how an
   approval is *written*, not what it computes, so a count already booked must
   not move by a single fil.

5. **Approve one small stock count end to end** — ideally a one- or two-item
   count created for the purpose — and confirm the shelf, the cost-history row
   and the usage row all appear, and that the preview total matched what was
   booked. This is the one new path that cannot work at all without the
   migration, so it is the check that proves the two are in step.

6. **Edit that count** and confirm the stock follows the corrected number and
   the count remains approved. That exercises `apply_count_edit`, the
   three-nested-call path.

7. **Sign in as a worker** and confirm no financial figure is visible anywhere.

8. **Lift maintenance.**

9. **After reopening:** watch the first EOD a worker submits end to end, and
   re-run the allocation preview — it should find nothing left to place:

```bash
scripts/staging.sh allocate-preview --db-url "$PROD_DB_URL"
```

## Stage 5 — rollback, if verification fails

Pick by what failed. **Start with the cheapest that fits** — the migration is
additive, so a code problem does not need a database rollback.

### A. Code rollback — the default

For anything wrong in the application: a page, a figure on screen, a failing
submission.

**Redeploy the previous Vercel deployment** (Vercel → Deployments → the
deployment before this one → Promote to Production). The five new functions stay
in the database, unused and harmless, because the old code never calls them.

This loses nothing. A count approved during the window keeps its effect, and
that effect is correct under either version of the code: it is ordinary
`inventory_usage` and `inventory_cost_history` rows that the old code reads the
same way.

### B. Drop the functions — only if the migration itself is implicated

Only after A, because the new code needs them. `20260819` creates nothing but
functions, so this is a complete reversal of it:

```bash
psql "$PROD_DB_URL" -c "BEGIN; DROP FUNCTION IF EXISTS public.apply_count_edit(uuid,uuid,text,date,jsonb,jsonb,jsonb,text,text,boolean); DROP FUNCTION IF EXISTS public.apply_count_approval(uuid,uuid,jsonb,jsonb,text,text); DROP FUNCTION IF EXISTS public.revert_count_stock(uuid); DROP FUNCTION IF EXISTS public.apply_count_plan_lines(uuid,jsonb); DROP FUNCTION IF EXISTS public.check_count_guard(uuid[],jsonb); COMMIT;"
```

Then remove the row from the migration ledger so a later `db push` re-applies
it:

```bash
psql "$PROD_DB_URL" -c "DELETE FROM supabase_migrations.schema_migrations WHERE version = '20260819'"
```

Re-applying is idempotent: every statement is `CREATE OR REPLACE`.

### C. Restore from backup — last resort

Only if **financial data is actually wrong** — a figure in the "unintended"
list above has moved and A and B do not explain it.

This loses every transaction recorded since the backup, so it is the on-call
person's decision, not an automatic step.

1. Keep maintenance on.
2. Prefer **PITR** to a point just before the window: it is finer-grained than
   the dump and loses less.
3. If restoring the dump instead, restore the **data-only** dump over the
   pre-migration schema, in a transaction, and verify row counts against the
   manifest before committing.
4. Re-run stage 4's fingerprint against the restored database and diff against
   `baseline-before.txt`. It must be empty.
5. Then decide whether to retry the deployment or to stop and investigate.

**Keep both dumps and `baseline-before.txt` until you have closed a clean
month-end.**

---

## What is still outside this deployment

Each is separately approved and none of it is part of the window:

- The **historical correction** of the six affected counts (preview only so far).
- The **zero-cost packaging restatement** — blocked on real prices, and on
  whether lid cost is already inside the cup price.
- The two **unit-label corrections**: Black Gloves `pc` → `box`, Cookies Bag
  `pc` → `pack`.
- The **baseline count**.
