# Rush OS — Pre-deployment review

**Reviewed:** 2026-12-06 · **Branch:** `claude/sharp-brown-1s3zrd` · **Head:** `592269c`
**Scope:** every phase of the approved accounting-remediation roadmap, phases 1–10, with Phase 5 (Part A historical corrections) deliberately skipped.

**Nothing in this review changed production.** No migration was applied to the
live database, no production record was modified, nothing was merged and nothing
was deployed. Every figure quoted from production came from a read-only `SELECT`.

---

## Read this first — three findings that change what you do next

> **Correction, 2026-12-08 — the pending migration count was wrong, and it was
> wrong in your favour. Production is at `20260818`, not `20260726`. Exactly
> ONE migration is pending: `20260819_atomic_count_approval`.**
>
> I had been reading the pending set from a hard-coded constant in
> `scripts/staging.sh` (`LAST_APPLIED="20260726_purchase_unit_cost_precision"`)
> instead of from the database. Production's own
> `supabase_migrations.schema_migrations` lists every version through
> `20260818`. Verified read-only, and confirmed by the data rather than the
> ledger of versions alone:
>
> | Claim in this document | What production actually holds |
> |---|---|
> | `20260809` pending, so every `fee_kind` is `null` | **0 of 10** commission rows untyped — the backfill has run |
> | `20260810` pending, so there are no allocations | **551** allocation rows |
> | 24 migrations pending | **1** — `20260819`; the other 23 are live |
> | `20260819`'s functions may exist | Absent, as expected: it really is pending |
>
> **This retires §1's mandatory-maintenance-window argument.** That argument
> rested entirely on `20260809`: new code reading a `fee_kind` that the
> migration had not yet populated would have silently dropped the recorded card
> and BenefitPay fees out of the P&L and reported a *better* profit than the
> truth. That hazard is already behind us — the column is populated in
> production today, and the running deployment is already reading it correctly.
>
> What is left is a single **additive, function-only** migration: five
> `CREATE OR REPLACE FUNCTION` statements and their grants. It adds no table,
> no column, no constraint, no index, and changes no data — so there is no
> rename to be caught mid-flight and no figure it can move. The deploy-order
> risk is now **fail-safe rather than silent**: deploy the code before the
> migration and a count approval fails outright with "could not find the
> function", which is loud, harmless and fixed by applying the migration. Apply
> the migration before deploying and nothing calls the new functions at all.
>
> **So: migration first, then deploy, and a maintenance window is no longer
> mandatory** — only sensible, and a short one. The one thing to avoid is a
> worker approving a count in the gap between the two, which is a minute or two
> if you apply the migration immediately before the deploy. Everything else in
> §7 still stands, and stage 1 (a real Supabase staging project with PostgREST,
> Auth and Postgres 17.x) is still the outstanding requirement.
>
> I am stating this plainly because it cuts against what I told you twice
> before: I said the window was mandatory, and the reason I gave is no longer
> true.

> **Correction, 2026-12-08 — and one that cuts the other way: a
> "permission denied" I reported as a deploy blocker was an artifact of my own
> test cluster.** While probing `20260819` I hit
> `ERROR: permission denied for function check_count_guard` on every count
> approval, traced it to the appliers being caller-rights rather than
> `SECURITY DEFINER` (Postgres checks `EXECUTE` on a nested call against the
> CALLER), and found the same shape in four already-live functions. On the
> evidence in front of me that was a batch that could not ship.
>
> It was not. Supabase sets `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT
> EXECUTE ON FUNCTIONS TO anon, authenticated, service_role` on the project, so
> every function created in `public` is handed explicit grants at creation and
> the migrations' `REVOKE EXECUTE ... FROM PUBLIC` strips only the implicit
> PUBLIC grant. In production `authenticated` has always held `EXECUTE` on all
> of them — which is why EOD approval and purchase editing have been working
> for weeks. `scripts/dev-db.sh` runs a plain Postgres with no such default
> privileges, so a revoked helper ended up callable by nobody and the dev
> cluster gave the opposite answer to production.
>
> Three things came out of it that are worth having:
>
> 1. **`supabase/dev-shim.sql` now reproduces those default privileges**, so the
>    disposable cluster answers the way production does. It already did this for
>    tables and sequences; functions were the gap.
> 2. **Two existing SQL tests were asserting something that was never true** —
>    `closing_approval.sql` ("`post_closing_effects` is callable by any
>    logged-in user" → raise) and `purchase_edit.sql` ("a worker called
>    `apply_stock_delta` directly" → raise). Both passed only because of the
>    missing grants. They now assert the control that actually operates: a
>    worker calling the helper directly **moves no stock and writes no ledger
>    row**, because `inventory_items`, `inventory_cost_history` and
>    `inventory_usage` carry owner/pos_manager policies with `USING` *and*
>    `WITH CHECK` and no worker policy at all.
> 3. **`supabase/tests/function_privileges.sql`** (new, 20 assertions) drives a
>    real approval and a real correction as role `authenticated` with an owner's
>    JWT claim — the way PostgREST invokes them — which no other test could
>    reach, since the service tests stub the database and every other SQL test
>    runs as the cluster superuser. It also asserts the general invariant over
>    the whole schema: no caller-rights function a session can call in turn
>    calls one it cannot. That check is in `staging-verify.sql` too.
>
> The `REVOKE ... FROM PUBLIC` lines stay — they mark a helper internal — but
> they are **not** a security boundary on Supabase, and the comments that
> claimed otherwise have been corrected in `20260805` and `20260819`.


> **Added 2026-12-06, after the staging rehearsal: a fourth, and it is the most
> serious one in this document.** An unauthenticated caller — anyone holding
> the publishable key, which is in the browser bundle of every deployment by
> design — can **write to `inventory_items`, `purchases` and `purchase_items`
> through the four `*_worker` views, with RLS bypassed.** `UPDATE
> inventory_items_worker SET stock_base_qty = 0` reported **UPDATE 69** on the
> rehearsal database, from a role that had not signed in. The same callers can
> read those views too. Verified in production's own catalog, read-only: all
> four views are `security_invoker = false` and `anon` holds SELECT, UPDATE and
> DELETE on each. No money is exposed — the views are cost-free, and that part
> of the design is correct — but the stock ledger is writable by the public.
> Fixed in `20260818_worker_view_grants.sql`; the full account is in §3's
> Security subsection. **This raises the priority of the deployment window: the
> fix ships with it.**
>
> **The pending migration count is now 24, not 20.** The twenty you approved are
> unchanged. Four were added since, all of them because you asked for something
> that turned them up: `20260816` (the previewable allocation pass, from "ensure
> it does not create duplicate bank movements"), `20260817` (the `is_owner()`
> privilege escalation), `20260818` (this one) and `20260819` (approving and
> correcting an inventory count in one transaction, from "a failed approval must
> not leave partially adjusted inventory"). None of them changes a financial
> figure.
>
> **`20260819` is required by the code in this branch**, which is the one thing
> that separates it from the other three: count approval and count correction now
> call its functions. Deploying the code without it breaks approving a count
> outright — which only reinforces the one-window rule below.


### 1. Deploying code and applying migrations must happen in one window. Neither order is safe alone.

Four columns are **renamed** in the pending migrations:

| Migration | Old name | New name |
|---|---|---|
| `20260728` | `expenses.spent_on` | `recognised_on` |
| `20260808` | `settlements.fee_fils` | `accrued_fee_fils` |
| `20260810` | `settlements.actual_fils` | `retired_fils` |
| `20260815` | `daily_closings.gross_sales_fils` | `net_sales_fils` |

A rename breaks whichever side is behind. Migrate first and the **currently
deployed** code starts failing on expenses, settlements and closings. Deploy
first and the **new** code fails the same way until the migrations land.

Worse than failing: there is one case where new code against an old database
**succeeds and is wrong**. The old profit rule excluded fees by channel
(`commissionEntries.filter(c => c.channel !== "delivery")`); the new rule asks
`feeReachesPl(channel, kind)`, which returns `false` when `kind` is `null`.
Before `20260809` runs, every `fee_kind` is `null`, so the new code would
silently drop **every** card and BenefitPay processing fee out of the P&L and
report a *better* profit than the truth — **90,871 fils** of it inside the
audited 1 Aug – 3 Dec window, **167,666 fils** across all time.

**Therefore: a short maintenance window is mandatory.** Put the app in
maintenance, back up, run all 24 migrations, deploy, verify, reopen. The
full procedure is §7. Expect roughly 15 minutes of downtime, chosen outside
trading hours.

> **Superseded — see the first correction at the top of this document.** 23 of
> those 24 migrations are already applied in production, `20260809` among them,
> so the hazard this section is built on has already passed. One additive,
> function-only migration is pending. A window is prudent, not mandatory.

### 2. Correction: the historical payouts *are* allocated by `20260810`. I was wrong.

I reported that `allocate_settlement_payment` is only called from `recordPayout`
and `recordCommission`, that no migration backfills history, and that
receivables would therefore keep reporting ~5,520.729 BHD until a separate
approved pass was run.

**That was wrong.** `20260810` ends with a `DO $backfill$` block that replays
every existing payout, and every fee additional to the accrual, through
`allocate_settlement_payment` oldest-first, inside the migration's own
transaction. I had read the function definitions and stopped before the end of
the file. The 177 payouts are allocated the moment the migration is applied.

So receivables are corrected automatically, and no owner-approved data operation
is needed for them.

Two things still needed doing, and are now built (`20260816_allocation_backfill.sql`):

- **A preview.** `20260810`'s block runs unconditionally as part of the schema
  push and reports one log line. Since the allocation is a *reconstruction* —
  nobody wrote down which days a lump sum covered — you asked to see it before
  it happens, which is right.
- **A re-runnable pass with a money guard.** `allocate_settlement_payment`
  raises on an already-allocated payment, so `20260810`'s block cannot run
  twice; any payout you record between now and the deploy, on code that does not
  allocate, would be stranded. And the worst thing an allocation could do is
  credit the bank twice, so that is now asserted rather than reasoned about.

### 2a. The receivable figure itself was also wrong: it is 767.663 BHD, not 935.329.

Accrued 5,601,391 − received 4,666,062 = 935,329, and I reported that as the
true receivable. It is not. **167,666 of it is fees the providers kept**, and on
card and BenefitPay — which accrue *gross* — a kept fee settles the day rather
than remaining owed. Per channel:

| Channel | Accrued | Payouts | Fees that settle | Genuinely outstanding |
|---|---:|---:|---:|---:|
| Card | 4,236,975 | 3,827,339 (142) | 125,909 | **283,727** |
| Delivery | 1,079,928 | 801,823 (33) | 0 (236,392 already inside the accrual) | **278,105** |
| BenefitPay | 284,488 | 36,900 (2) | 41,757 | **205,831** |
| **Total** | **5,601,391** | **4,666,062 (177)** | **167,666** | **767,663** |

Delivery accrues *net*, so its 236,392 of per-order commission is already inside
`expected_fils` and must retire nothing — counting it would understate the
receivable. `fee_is_additional_to_accrual` is the rule, and it is the same rule
the P&L uses, which is why the two cannot disagree about a fee.

**So: expect "still owed" to fall from about 5,520.729 to 767.663 on deploy.**
That is the third distinct meaning of 167,666 in this review, and the reason the
number kept turning up where it did not belong.

### 3. A correction to something I told you earlier.

In the B6-2 notes I wrote that after migration `20260809` "Talabat's real cut
rises to nearer 52%". **That was wrong and I should not have published it
without computing it.**

The 180,000-fil Talabat row is labelled **"Commission"**. The backfill therefore
maps it to `fee_kind = 'order_commission'`, and an order commission on a
delivery platform deliberately does **not** reach the P&L, because the per-order
accrual at EOD already carries that money. `20260809` is written to move **no
closed month**: it preserves today's delivery figure exactly and makes the
correction *possible*. If that 180.000 was really a subscription, **you** re-type
it as `subscription` and only then does it reduce profit.

**And `20260809` changes nothing else either.** I also wrote that it brings
167,666 fils of card and BenefitPay fees into the P&L for the first time. It
does not: the *old* rule excluded fees by channel and therefore already
**included** every card and BenefitPay entry. Verified row by row against
production — see §4a. The fee line for 1 Aug – 3 Dec is **90,871 fils before the
migration and 90,871 after**, and the profit figure does not move.

167,666 is simply the total card and BenefitPay fee ever recorded. 90,871 of it
already sits inside the audited window and is already in the −749.464. The other
76,795 belongs to **July**, outside that window, where it reduced July's profit
both before and after.

---

## 1. Checklist of every approved requirement

Legend: **Done** = built and covered by tests · **Partial** = built, with a named
gap · **Deferred** = not built, reason given · **Declined** = judged wrong to
build, reason given.

### Governing requirements

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Atomicity is P0 and cross-cutting | **Done** | 8 plpgsql functions, one per row of the B0 table; 26 `.rpc(` call sites; failure-injection test per operation |
| 2 | Retroactive fixed costing flows into the main Profit Report | **Done** | `getProfitReport` reads `COALESCE(restated_cogs_fils, cogs_fils)`; basis toggle on the Profit page |
| 3 | Multiple restatements and reversals compose | **Done** | `original_cogs_fils` written once; three-overlapping-restatements test with the middle one reversed |
| 4 | Zero cash counts verified, not assumed missing | **Done** | `cash_counted_fils` nullable; a legitimate zero preserved as 0 with its variance; no bulk reclassification anywhere in the code |
| 5 | No redesigns, no enterprise complexity | **Done** | No route or nav restructuring; new UI reuses existing shadcn components and page layouts |
| 6 | Audit figures are benchmarks, not hardcoded targets | **Done** | Every benchmark recomputed independently in SQL at verification time, including today |
| 7 | No double-counting | **Done** | Six assertions, one per risk — see §3 |
| 8 | Separate branch, phased commits, tests per phase | **Done** | 25 commits on `claude/sharp-brown-1s3zrd`, one per task, tests green before each |
| 9 | Migrations tested in an isolated environment | **Partial** | Plain Postgres cluster (`scripts/dev-db.sh`), all 57 migrations replayed from scratch, 214 SQL cases green. **No PostgREST, no Auth/JWT, Postgres 16 vs production 17.6.** Full Supabase integration testing remains outstanding — §7 |
| 10 | Production stays read-only through development | **Done** | Zero writes to production. Verified: 37 migrations applied in production, unchanged |

### Part B1 — Pagination

| Item | Status | Notes |
|---|---|---|
| Bound every unpaged repository read | **Done** | Plan named 9; a systematic scan found **83**. All bounded |
| Shared `fetchAllPaged()` helper | **Done** | `src/repositories/paged.ts` |
| Guard test for unranged `.select()` | **Done** | `no-unpaged-reads.test.ts` names file, line, function, table |
| Pure aggregates pushed into Postgres RPC | **Deferred** | Deviation D1 — §2 |
| Acceptance: profit 1 Aug–3 Dec reads −749.464 BHD | **Done** | Recomputed independently in SQL; matches to the fil |

### Part B2 — Cash integrity and payment-method safety

| Item | Status | Notes |
|---|---|---|
| B2-1 expense editing with movement correction | **Done** | `updateExpense` + `PATCH` route; four writes in one plpgsql function |
| B2-1 immutable audit trail | **Done** | `expense_edits`, append-only at three levels — §3 |
| B2-2 no default payment method | **Done** | Starts unselected; submit blocked until chosen |
| B2-2 name the target account per option | **Done** | "Cash — from register" / "Bank transfer — from bank" |
| B2-2 current → projected balance | **Done** | `AccountBalanceLine`, on all seven money-out surfaces |
| B2-2 negative-register warning | **Done** | Explicit confirmation naming both figures; warns, never blocks |
| B2-3 refuse to delete source-linked movements | **Done** | `removeCashMovement` names the record that posted it |
| B2-3 tag both legs of a transfer | **Done** | Shared transfer id, `source_type = 'cash_transfer'` |
| B2-4 idempotency key on submit paths | **Done** | Partial unique indexes; insert-then-recover on 23505 |
| B2-4 advisory `reference`, deliberately non-unique | **Done** | Two identical genuine payouts both succeed; test asserts it |
| B2-4 never match on amount + date | **Done** | No value matching anywhere |
| B2-5 three dates on expenses | **Done** | `recognised_on` / `due_on` / `paid_on` |
| B2-5 no auto-backdating of cash payments | **Done** | Movement uses `paid_on`; backfill reads each expense's own movement date |
| B2-5 `todayInBahrain()` instead of UTC | **Done** | Fixed in `markRecurringPaid`, the expense form and four other defaults |
| B2-6 expected register balance from the full ledger | **Done** | Reads `cash_movements`; the five missing outflow types are now included |
| B2-6 NULL cash count, no variance, no movement | **Done** | `20260801` drops the NOT NULL default |
| B2-6 only an approved reconciliation posts an adjustment | **Done** | Tagged, reversible, date-scoped via `getBalanceAsOf` |
| B2-6 register reconciliation as a separate feature | **Done** | Register has never been reconciled; now can be |
| B0 EOD approval atomic | **Done** | Eight writes became one transaction (`e68792f`) |

### Part B3 — Ingredient costing accuracy

| Item | Status | Notes |
|---|---|---|
| B3-2 `cost_restatements` table | **Done** | `20260806` |
| B3-2 additive columns on `inventory_usage` | **Done** | `original_cogs_fils`, `restated_cogs_fils`, `restatement_id` |
| B3-2 mandatory preview before apply | **Done** | ΔCOGS / ΔGross / ΔNet per month, per product; revised recipe cost and margin |
| B3-2 main Profit Report reads restated cost | **Done** | Requirement 2 |
| B3-2 `costingVariance` display-only | **Done** | Test asserts `netProfit(restated) − netProfit(original) == costingVariance` |
| B3-2 Actual / Fixed / Variance toggle | **Done** | Reads the same two stored columns |
| B3-2 inventory valuation untouched | **Done** | `stock_value_fils` not written by a restatement |
| B3-2 overlap detected, not merged | **Done** | Supersede-or-narrow; `covering_restatement` resolves the winner |
| B3-2 reversals compose out of order | **Done** | Re-derives from `original_cogs_fils` + surviving restatements |
| B3-3 `inventory_cost_history` | **Done** | `20260804`, written by `adjustStock` |
| B3-3 cost breakdown panel | **Done** | Every contributing purchase with average before/after; opening stock and non-purchase movements as their own rows |
| B3-3 backfill from purchases + usage | **Done** | 206 purchase items + 9,710 usage rows; the rest marked pre-history |
| B3-3 suspicious-entry highlighting | **Done** | All five B3-1 rules |
| B3-4 reversing + replacing purchase correction | **Done** | `20260805`, atomic |
| B3-4 block zero-cost receipts at validation | **Done** | Protects the three pending 2026-12-04 purchases |
| B3-4 fix `Math.max(0, …)` clamping | **Done** | `e42dee8` — a reversal no longer invents stock |
| B3-4 fix the lost payable | **Done** | Same commit — a paid purchase can no longer pay nothing |

### Part B4 — Delivery platform and settlement accounting

| Item | Status | Notes |
|---|---|---|
| B4-1 a payout retires its accrual | **Done** | `20260810` + `allocate_settlement_payment` |
| B4-1 receivable = accrued − received, per channel and platform | **Done** | Partial matching supported |
| B4-1 remove the `Math.max(0, …)` clamp | **Done** | A negative balance is now visible |
| B4-1 `removeSettlement` reverses its bank cash-in | **Done** | Via B2-3's tagging rule |
| B4-1 **historical payouts allocated** | **Done** | `20260810`'s own `DO $backfill$` block, replayed oldest-first inside the migration transaction. Plus `20260816` for preview, re-run and the money guard — see finding 2 |
| B4-2 typed fee kinds reaching profit | **Done** | `20260809`; `feeReachesPl` is the single rule |
| B4-2 `platform_invoices` entity | **Done** | Status derived from its lines, never stored |
| B4-3 rate snapshot on delivery lines | **Done** | `20260808`. The columns exist and are snapshotted from now on; the backfill fills the accrued **fee** on 284 historical lines, and leaves `commission_bps` NULL on them — see §5 |
| B4-3 effective-dated `delivery_platform_rates` | **Done** | `platform_rate_on(platform, date)` |
| B4-3 recompute-commission-for-a-period with preview | **Done** | Fixes the Beanz 12.5%-vs-10% gap |
| B4-3 keep accrual and receipt in separate fields | **Done** | `accrued_fee_fils` vs `retired_fils`; the overwrite is gone |
| B4-4 `sales_date` on settlements | **Done** | `20260807`; 0 rows needed it — already correct |
| B4-4 fees split by day, not bucketed by `period_to` | **Done** | A fee spanning a month boundary now lands in both |
| B4-4 real date filters on Money and Delivery | **Done** | Reuses `resolvePeriod` / `monthBoundsOf` |
| B4-4 separate sales / invoice / payment dates | **Done** | Throughout |

### Part B5 — Liabilities, opening balances and reporting

| Item | Status | Notes |
|---|---|---|
| B5-1 dated `account_opening_balances` | **Done** | `20260811`. Explicitly **not** used to fix the current discrepancy |
| B5-2 expense payment states and real A/P | **Done** | Unpaid expenses now appear as liabilities |
| B5-2 typed owner capital and withdrawals | **Done** | `20260812` |
| B5-2 bank reconciliation as a first-class feature | **Done** | `20260813`, with as-of balances |
| B5-2 period close and lock | **Done** | `20260814`, enforced by triggers on the tables, not in the UI |
| B5-3 rename "Gross sales" → net sales | **Done** | `20260815` |
| B5-3 decide and document `discountFils` and `cashVarianceFils` | **Done** | Both documented as outside the rollup, with the reason |
| B5-3 missing-COGS / incomplete-closing warnings | **Done** | `importsCount` vs `closingsCount` compared and surfaced |
| B5-3 packaging cost | **Partial** | The *reporting* gap is closed (zero-cost packaging is flagged, items appear in the breakdown). Putting packaging into recipes is catalogue data entry, which is yours and the POS manager's, not a code change |
| B5-3 one expense-category vocabulary | **Done** | `RECURRING_TYPES` and `EXPENSE_CATEGORIES` reconciled |
| B5-3 timezone fixes | **Done** | `complimentary.ts`, `waste.ts`, plus the expiry-alert window found in B6-4 |

### Part B6 — Remainder (P2 / P3)

| Item | Status | Notes |
|---|---|---|
| Cash flow statement | **Done** | B6-1, profit → cash reconciliation |
| Profit-to-cash reconciliation | **Done** | B6-1 |
| Channel and platform profitability | **Done** | B6-2 |
| Month and year comparisons | **Partial** | Month-by-month trend built (B6-3), 12 months. **Year-on-year deferred**: the first closing is five months old, so there is no prior year to compare. The same view shows it when one exists |
| Inventory turnover | **Done (reframed)** | Days of cover per item (B6-4) is the same arithmetic pointed at a decision; a turnover ratio was judged a less useful presentation of it |
| Slow-moving and overstock alerts | **Partial** | Both are *reported*; only "not moving" raises an **alert**. Deviation D6 |
| Recipe-cost history | **Done** | Via `inventory_cost_history` |
| Supplier-price history | **Deferred** | 27 of 105 live purchases carry a `supplier_id`. The chart would show gaps that read as "this supplier stopped selling it" when they mean the field was blank. The fix is a one-line validator change making supplier required, which makes the worker's form stricter — your call, not mine |
| Working capital | **Declined** | Needs a balance sheet |
| Balance sheet | **Declined** | Needs an equity roll-forward the shop records nowhere. Inventing one is worse than not having the statement |
| Discount profitability | **Declined** | Genuinely not derivable: discounts are one daily total on `daily_closings` (903,071 fils over 157 approved days) and `pos_sales_rows` has **no discount column**. Any breakdown would be apportionment presented as measurement |
| Exports | **Declined** | P3; no requirement expressed beyond the list |
| Budget-vs-actual | **Declined** | P3; needs a budget the shop does not keep |
| Document attachments | **Declined** | P3; Supabase Storage work with no accounting benefit |
| Automated reconciliation checks | **Done** | Bank reconciliation (B5-2c) and the drift report cover it |
| Delivery "Report" tab reading dead columns | **Done** | Fixed in Phase 8 |

### Part A — Historical corrections (Phase 5)

| Item | Status |
|---|---|
| A1 register and bank corrections | **Deferred — awaiting your approval.** Not started by design |
| A2 per-day cash-count classification | **Deferred — awaiting your approval.** The software side (nullable count, no bulk reclassification) is done |
| A3 salary filed under "Rent" | **Deferred — awaiting your approval.** The safe edit path (B2-1) now exists |
| A4 four investigations | **Deferred — needs your bank statement.** §9 |

---

## 2. Every deviation from the approved roadmap, and why

**D1 — Aggregates paginated in the app instead of pushed into Postgres RPC (B1).**
The roadmap said "push the six pure-aggregate call sites into Postgres RPC". RPC
needs a production migration, and requirement 10 blocked migrations at that
point. It would also have forced the test stub to reimplement the aggregate
logic, weakening coverage of the most financially critical function in the app.
Pagination is pure application code, needs no migration, and meets the
correctness goal exactly. RPC is now deferred as a **performance** change, not a
correctness one — at current volumes (9,651 usage rows) it is not needed.

**D2 — Expense edits replace the movement and keep a before/after snapshot,
instead of posting reversal + replacement pairs (B2-1).**
The roadmap asked for reversing entries. Three ledger rows per correction is
unreadable for someone who opens the Cash Log daily, and a reversal dated today
would leave every historical daily balance wrong — the cash never actually moved
twice. Instead `expense_edits` keeps a complete `jsonb` snapshot of the expense,
its lines and its movements, append-only. The audit trail is stronger than
reversal pairs (it captures *all three dates*, the method, the account and the
note, not just the amount), and the ledger stays legible. §3 shows the
immutability proof.

**D3 — `spent_on` was renamed to `recognised_on`, not kept alongside a new
column (B2-5).** Two columns both meaning "when" is precisely the
silent-divergence class under remediation. The rename made the compiler find all
seven call sites. It is also the reason a maintenance window is needed (finding 1).

**D4 — Isolated environment is plain Postgres, not `supabase start`
(requirement 9).** There is no Docker daemon in this container, so
`supabase start` cannot run. `scripts/dev-db.sh` + `supabase/dev-shim.sql` stand
up a real Postgres cluster with the roles, `auth.users`, `auth.uid()`,
`auth.role()` and default GRANTs that Supabase provides. That gives real DDL,
constraints, triggers, RLS and transactions — so the atomicity and permission
tests are genuine. It does **not** give PostgREST (the 1,000-row cap is not
reproduced), Auth/JWT (RLS is driven by setting `request.jwt.claim.sub`),
Storage, Realtime or Edge Functions, and it is Postgres 16 against production's
17.6. **Full Supabase integration testing therefore remains an outstanding
requirement before deployment** — §7, stage 1.

**D5 — ~~Historical payouts are not allocated~~ — withdrawn; I was wrong.**
I recorded this as the deferral that mattered most. `20260810` ends with a
backfill block that replays every payout and every additional fee through
`allocate_settlement_payment` oldest-first, inside the migration transaction. It
is not deferred and it needs no approval beyond approving the migration. What
was genuinely missing — a preview, a money guard, and a pass that can run a
second time — is built in `20260816`. See finding 2.

**D6 — Only "not moving" raises an alert; overstock is reported but not alerted
(B6-4).** The roadmap said "slow-moving and overstock alerts". Overstock is a
standing balance, not something to act on today — 13 lines that never clear would
train you to stop reading the alerts page. Overstock has a panel on Inventory
Insights with the numbers; "not moving" (stock with value, absent from every
usage row) is the half that is actionable, and it costs no extra database reads.

**D7 — Year-on-year comparison not built (B6).** There is no prior year. The
first closing is five months old. The trend view takes twelve months and will
show a second year the moment one exists; nothing further is needed.

**D8 — Inventory turnover delivered as days-of-cover per item, not a ratio
(B6).** Same arithmetic, pointed at a decision. "WhiteChoclate Powder: 506 days
of cover, 253.223 BHD, 93.480 of it excess" tells you what to stop buying. "Stock
turnover 1.4×" does not.

**D9 — Supplier price history not built (B6).** Coverage, not schema: 27 of 105
live purchases carry a supplier. Explained in §1.

**D10 — Discount profitability, balance sheet, working capital, exports,
budget-vs-actual and attachments declined.** Reasons in §1. Each was
re-measured against production rather than carried forward from the roadmap's
prose — which is how two of my own earlier claims got caught and corrected.

---

## 3. Financial calculations, atomicity, security, permissions, double-counting

### Financial calculations

**Money is integer fils everywhere.** No floating-point BHD arithmetic was
introduced. One precision defect was found and fixed during B6-3: break-even was
being derived from a rounded `contributionMarginBps`, which put it 93 fils out.
Money is now derived from money.

**The break-even defect found by looking at the screen.** The trend view showed
September with 1,159.269 of revenue against 1,074.112 "needed to break even" —
and a 126.437 loss beside it. Both cannot be true. The divisor was summing
expenses only, so every cost that is not an expense (COGS over-recovery, fees,
losses) was missing. The fix reads the cost base back out of the profit the month
actually made:

```
costsToCoverFils = contributionFils − netProfitFils
breakEvenRevenue = costsToCoverFils × revenue ÷ contribution
```

September's real break-even is **1,354.816**, and the distance is −195.547.
Proved able to fail: restoring the old divisor fails two tests.

**Part-months are marked, not compared.** A month four days old was being
reported as a collapse that was really a calendar. `partial: boolean` now flows
through, the headline change spans whole months only, and the partial row reads
"4 days so far" with the vs-previous column suppressed.

**Benchmarks recomputed, not asserted.** Requirement 6. The −749.464 BHD
benchmark was recomputed in SQL from live data again today:
revenue 4,697,219 − COGS 1,480,274 − expenses 3,310,280 − delivery fees 269,380
− other fees 90,871 − losses 121,779 + other P&L (−174,099) = **−749,464 fils**.
The same formula on the truncated read gives **+631,763**.

### Database atomicity

All eight operations from the B0 table are single plpgsql transactions. 26
`.rpc(` call sites in the repository layer. Every one has a test that injects a
failure mid-operation and asserts zero partial state:

| Operation | Function | Failure test |
|---|---|---|
| Expense edit / method change | `apply_expense_edit` | "four rejected edits left zero partial state" |
| Payment correction | same path | included above |
| Register→bank transfer | `transfer_register_to_bank` | "a failure part-way through left neither leg" |
| Purchase correction | `apply_purchase_edit` | `purchase_edit.sql`, 8 cases |
| Inventory adjustment | within the above | `cost_history.sql` |
| Settlement reconciliation | `allocate_settlement_payment` | "a failure at the third settlement left zero partial state" |
| Cost restatement apply/reverse | `apply_cost_restatement` | "a failed restatement leaves nothing behind" |
| EOD approval | `approve_daily_closing` | `closing_approval.sql`, 10 cases |

**The Phase 2 compensating delete is gone.** `transferToBank` originally posted
leg one, posted leg two, and deleted leg one if leg two failed — which fails if
the *delete* fails. It now calls `transfer_register_to_bank`, one transaction,
both legs or neither. This was the specific item you asked to revisit once
isolated Postgres testing existed.

**The original `updatePurchase` defect is fixed** (`e42dee8`): a `needs_review`
purchase marked paid by bank set `is_paid = true`, posted no cash movement, and
had already deleted the prior one — permanently "paid", never debiting the bank,
gone from payables forever.

**214 SQL test cases across 19 files**, all green after
`scripts/dev-db.sh reset` replayed all 57 migrations from scratch.

### Security

> **Corrected after the staging rehearsal.** This section first said two
> `SECURITY DEFINER` functions exist. **There are six.** I had scoped the search
> to the migrations this remediation added, and the four older ones — three of
> them from the very first migration — were never in the result set. Two of
> those four are the functions **every RLS policy in the database is written in
> terms of**, and both were unsafe. The finding below is therefore more serious
> than what I originally reported, and the fix is in a migration of its own
> (`20260817_definer_search_path.sql`).

**Six `SECURITY DEFINER` functions exist. Four were unsafe. All six are now
hardened.**

| Function | Was | Now |
|---|---|---|
| `is_owner()` | `search_path = public` | `public, pg_temp` |
| `is_pos_manager()` | `search_path = public` | `public, pg_temp` |
| `handle_new_user()` | `search_path = public` | `public, pg_temp` |
| `promote_first_user()` | `search_path = public` | `public, pg_temp` |
| `covering_restatement()` | `search_path = public` | `public, pg_temp` |
| `platform_rate_on()` | already `public, pg_temp` | unchanged |

All four unsafe ones were `search_path = public` — not missing a search path,
which would be the easier mistake to spot, but naming one that omits `pg_temp`.
That is the trap: writing `SET search_path = public` looks like locking the path
down, and it is the single character short of doing so.

Postgres searches the temporary schema **first** unless `pg_temp` is named
explicitly, and `authenticated` holds `TEMPORARY` on the database. So a signed-in
user could create a temp table called `profiles`, give themselves a row saying
`role = 'owner'`, and `is_owner()` — running with the definer's rights, reading
`profiles` unqualified — would read the forged table instead of the real one.
Since `is_owner()` is the predicate behind the RLS policies on settlements,
expenses, cash movements, purchases and the rest, that is not one function
compromised; it is the whole permission model.

**Demonstrated, not theorised.** On the seeded staging database, as a worker:

```
before:  settlements 0   expenses 0   cash_movements 0
  create temp table profiles (id uuid primary key, role text, display_name text);
  insert into profiles values (<worker uuid>, 'owner', 'x');
after:   settlements 804 expenses 40  cash_movements 497
```

After the fix the same three statements return `false`, then 0, 0, 0.

**Honest reach.** This is *not* exploitable through PostgREST, which never runs
`CREATE TEMP TABLE` — so a worker with only the app and an anon key could not
have used it. It was open to anything able to run arbitrary SQL as
`authenticated`: a leaked connection string, a future RPC that takes SQL, a SQL
console session, a database user provisioned for reporting. The right way to
read it is that the database's permission model was depending on PostgREST's
narrowness rather than on its own grants.

`pg_temp` is named **last**, after `public`, so it can shadow nothing. The
migration also carries a `DO` guard that **fails the migration** if any
`SECURITY DEFINER` function in `public` is ever created without `pg_temp` in its
search path, and the exploit above is kept as a regression test
(`supabase/tests/definer_search_path.sql`, 3 cases) — including a case asserting
that `pg_temp` is last and not first, since `pg_temp, public` would reintroduce
the hole while looking fixed.

Everything else is `SECURITY INVOKER`, so RLS applies to it.

#### The worker views: readable and writable without signing in

> **Found during the staging rehearsal, 2026-12-06. This is the most serious
> defect in the whole review, and unlike the one above it needs no DDL and no
> account.**

Four views exist so a worker can read operational data with no cost column in
it, and the column lists are right — checked, none of the four exposes a cost,
price, margin or fils column:

| View | What it hides |
|---|---|
| `inventory_items_worker` | `stock_value_fils`, `default_cost_fils`, `costing_method` |
| `purchases_worker` | `total_fils`, `paid_method`, `paid_on` |
| `purchase_items_worker` | `unit_cost_fils`, `line_total_fils` |
| `delivery_platforms_worker` | `commission_bps`, `fixed_fee_fils` |

Each is declared `WITH (security_invoker = false)` on purpose, so it reads as
its owner and therefore past the owner-only RLS on its base table. That is the
mechanism that lets a worker see inventory at all, and it is a reasonable
design: `inventory_items` has no worker policy *deliberately*, because RLS is
row-level and a worker policy on the base table would hand over the cost
columns along with the rows.

**The defect is in the grants, and it is a Supabase trap.** Each migration that
created one of these views ended with the correct intent —

```sql
GRANT SELECT ON inventory_items_worker TO authenticated;
```

— but a `GRANT` only ever adds. Supabase ships with

```sql
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
```

so by the time that line ran the view already held the full
INSERT/SELECT/UPDATE/DELETE set for `anon` and `authenticated` both. The
explicit `GRANT SELECT` was a subset of what was already there: it added
nothing, and took nothing away.

**Verified against production, read-only, in the catalog:**

| View | `security_invoker` | `anon` SELECT | `anon` UPDATE | `anon` DELETE |
|---|---|---|---|---|
| `delivery_platforms_worker` | false | yes | yes | yes |
| `inventory_items_worker` | false | yes | yes | yes |
| `purchase_items_worker` | false | yes | yes | yes |
| `purchases_worker` | false | yes | yes | yes |

Two consequences.

**Read without signing in.** `anon` is the role an unauthenticated caller
holds — a browser with nothing but the publishable key, which is in the bundle
of every deployment by design and is not a secret. On the rehearsal database, as
`anon`: 69 inventory items with their stock levels, 151 purchase headers, 228
purchase lines, 4 platforms. No money, but not nothing — supplier ids, what the
shop stocks and how much of it there is.

**Write that bypasses RLS.** All four are simple single-table or single-join
views with no aggregate, so Postgres makes them auto-updatable; and because
`security_invoker = false`, a write through one executes with the view owner's
rights, which is to say past RLS. Demonstrated on the rehearsal database inside
a transaction that was rolled back:

```
SET ROLE anon;
UPDATE inventory_items_worker SET stock_base_qty = 0;
-- UPDATE 69
```

Every item's stock to zero, from a role that has not logged in. The same shape
reaches `purchases` and `purchase_items`.

**Honest reach.** More reachable than the `is_owner()` defect above, which
needed the ability to run DDL. This one is an ordinary PostgREST request:
PostgREST exposes views in `public` alongside tables, serves unauthenticated
requests as `anon`, and honours writes to an auto-updatable view. **The HTTP
path has not been exercised and will not be against production** — proving a
destructive write by performing it is not a test. It is proved at the layer
where it is decided, the grants, which are what PostgREST obeys; and
`scripts/staging.sh anon-probe` runs the read and the rejected write over real
PostgREST against staging, which is where the HTTP half gets confirmed.

**The fix** (`20260818_worker_view_grants.sql`): revoke the lot, grant back
`SELECT` to `authenticated`. Every call site in `src/repositories/` is a
`.select()`, so that is the whole requirement. `security_invoker` is
deliberately left `false` — turning it on would make the views respect RLS and
immediately return nothing to a worker, and the only way to give the rows back
would be a worker policy on the base tables, which is exactly the cost exposure
the views exist to prevent. The right control for a view that reads past RLS is
that it is read-only and that only a signed-in role can read it.

**13 SQL cases** (`supabase/tests/worker_view_grants.sql`), and they were proved
to fail against the old grants, not merely to pass against the new ones:
re-granting `ALL` to `anon` and `authenticated` reports

```
FAIL  anon reads none of the worker views (leaked: inventory_items_worker
      purchases_worker purchase_items_worker delivery_platforms_worker)
FAIL  no write through a worker view, as anon or as a worker (anon could
      UPDATE; anon could DELETE; authenticated could UPDATE; authenticated
      could DELETE)
```

The migration also carries a guard that fails if any future view in `public`
reads past RLS while being readable by `anon` or writable by anyone — because
the default privileges that caused this belong to the Supabase project, not to
this repository, and will keep over-granting every new view.

**No secrets, financial exports, PINs or PII are committed.** Checked across the
whole branch.

### Permissions

All 13 new tables have RLS **enabled** and at least one policy. Coverage:

| Table | Policy |
|---|---|
| `expense_edits` | owner read + append only; `UPDATE`/`DELETE` revoked; trigger raises |
| `cost_restatements`, `restatement_rows` | `is_owner()` only |
| `inventory_cost_history` | `is_owner()` **or** `is_pos_manager()` — cost is in the POS manager's remit per CLAUDE.md |
| `delivery_platform_rates`, `platform_invoices`, `settlement_allocations` | `is_owner()` only |
| `account_opening_balances`, `owner_capital_movements`, `bank_reconciliations`, `bank_reconciliation_lines` | `is_owner()` only |
| `period_locks` | owner writes; **any authenticated user reads** — a worker's submission must be able to discover that a period is locked |

Tested from the worker's side, not just asserted: "a worker cannot transfer money
(RLS still applies)", "a worker can neither read nor apply a restatement".
**Workers still see no financial or profit data anywhere**, and no balance figures
were added to any worker screen — the overdraw figures went on the owner's review
page instead.

### Expense audit immutability (you asked specifically)

Three independent layers, so even a service-role key cannot rewrite history:

1. **RLS**: read + append policies only.
2. **`REVOKE UPDATE, DELETE ON expense_edits FROM authenticated`**.
3. **A `BEFORE UPDATE OR DELETE` trigger that raises** — this is the layer the
   service role cannot bypass, because the service role bypasses RLS but not
   triggers.

The snapshot is taken `FOR UPDATE OF e` inside the edit transaction:

```sql
jsonb_build_object(
  'expense',   to_jsonb(e),
  'lines',     (… expense_lines …),
  'movements', (… cash_movements …))
```

So **previous amounts, all three dates, payment method, account, note, every
line and every ledger movement** are recoverable from any edit. Covered by
`expense_audit.sql` (3 cases) and `expense_edit.sql` (10 cases).

### Double-counting — one assertion per risk

| Risk | Assertion | Status |
|---|---|---|
| Delivery commission | an accrual and a recorded delivery fee never both reduce profit for the same platform-day | **Pass** — `feeReachesPl(channel, kind)` returns false only for `order_commission` on `delivery` |
| Platform fees | subscription / marketing / processing appear exactly once, via the typed path | **Pass** |
| Packaging | enters COGS only through recipes; no per-order add-on | **Pass** |
| Costing variance | `netProfit(restated) − netProfit(original) == costingVariance` | **Pass** — exact, to the fil |
| Complimentary | stays an "of which" inside POS COGS | **Pass** |
| Expenses | expense totals and their cash movements never both hit the P&L | **Pass** |

**One subtlety worth stating, because it is where a double-count would hide.**
Card and BenefitPay accrue **gross** (`expectedFils = <channel>SalesFils`,
`accruedFeeFils: null`); delivery accrues **net**
(`expectedFils = max(0, salesFils − fee)`, `accruedFeeFils: fee`). Verified in
`src/services/daily-closing.ts`. This means delivery's 236,392 of recorded
commission must **not** be subtracted from its receivable gap again. The database
mirror of the rule is exact:

```sql
fee_is_additional_to_accrual(p_channel, p_fee_kind) =
  p_fee_kind IS NOT NULL
  AND NOT (p_channel = 'delivery' AND p_fee_kind = 'order_commission')
```

Same words as `feeReachesPl` in `src/lib/calculations/settlement-fees.ts`. One
rule, two places, identical.

---

## 4. The five features you named, confirmed working

### Retroactive fixed costing

`cost_restatements` + three additive columns on `inventory_usage`. Preview is
mandatory and shows ΔCOGS, ΔGross, ΔNet per month and per product plus revised
recipe cost and product margin, before anything is written. Applying it moves
the **main** Profit Report, not a side report. `original_cogs_fils` is written
once and never overwritten, so a full reversal lands back on it to the fil, and
reversals can be applied out of order. Overlaps are detected and you choose
supersede-or-narrow; `covering_restatement` decides which restatement currently
owns a row. Inventory valuation (`stock_value_fils`) is untouched — a restatement
moves the P&L, never the balance sheet. The full-restatement benchmark
(−726.257 BHD, a 23.207 improvement) equals the reported `costingVariance`
exactly, and a test fails if it is ever double-applied.
**12 SQL cases + the overlapping-restatement unit tests.**

### Weighted-average purchase breakdown

`inventory_cost_history`, written by `adjustStock`, gives every contributing
movement: date, supplier, reference, purchased quantity, package size, unit of
measure, total cost, **converted cost per base unit**, quantity before, **average
before**, **average after**, remaining value. Opening stock and non-purchase
movements (counts, waste, negative-stock shortfalls) appear as their own rows, so
the running average always reconciles — which it could not before, because
`reconcileCount` revalues stock in place. Backfilled from 206 purchase items and
9,710 usage rows; what cannot be reconstructed is marked "pre-history" rather
than guessed. All five suspicious-entry rules from B3-1 are live, so the Fairy
Dish Soap 400× and Arwa Water 36× entries are flagged on sight. **6 SQL cases.**

### Expense corrections

`updateExpense` + `PATCH`, four writes in one transaction. Changing the method
from Cash to Bank transfer moves the money between accounts automatically —
exactly the September case that put the register negative. Amount, all three
dates, lines, note and method are all editable, the expense keeps its id, and
every edit writes an immutable snapshot. Before this, **0 of 40 expenses had ever
been modified** because there was no edit path at all. **10 + 3 SQL cases.**

### Cash counting

`cash_counted_fils` is nullable. No count → **no variance, no ledger entry, no
P&L effect**. A legitimate zero count is preserved as 0 and keeps its variance —
nothing bulk-reclassifies, per requirement 4. Expected register balance now comes
from the full `cash_movements` ledger (the old `computeExpectedCashFils` read
only `register_cash_outs` and cash purchases, missing five outflow types). Only
an explicitly approved reconciliation posts an adjustment, tagged and reversible,
measured against the balance **as of the day counted** — fixing the bug where a
backdated check was compared with today's all-time balance. Register
reconciliation now exists; in five months only two balance checks had ever been
done, both on the bank. **6 + 12 SQL cases.**

### Delivery settlement reconciliation

A payout retires its matching accrual through `allocate_settlement_payment`, with
partial matching. Receivable = accrued − received per channel and per platform,
and the `Math.max(0, …)` clamp that hid negatives is gone. Accrual and receipt
live in separate fields (`accrued_fee_fils` / `retired_fils`), so
`confirmSettlementReceived` can no longer overwrite the commission expense and
retroactively improve a closed month. Rate snapshots on every delivery line plus
effective-dated `delivery_platform_rates` mean the Beanz 12.5%-vs-10% gap is both
visible and correctable, with a preview. **16 SQL cases.**

**The caveat, repeated because it matters:** this is correct for every payout
recorded from now on, **and** for the 177 already in the database: `20260810`
replays them as part of its own transaction. `20260816` adds the preview, the
money guard and a re-runnable pass — see finding 2 and §9.

---

## 4a. Reconciling −749.464 BHD with the 167.666 BHD of fees

You asked about an apparent inconsistency between these two numbers. You were
right to: **I had it wrong, and the error had reached a verification criterion
in §7 that would have made you halt the deployment for no reason.** Here is the
whole thing, computed from production read-only.

There are exactly ten recorded fee entries in the database. Every one has both
period dates — **none is dateless.** Under the old rule a fee reached the P&L if
its `period_to` fell inside the window and its channel was not `delivery`; under
the new rule a fee is apportioned across the days of its window and reaches the
P&L unless it is an `order_commission` on `delivery`. For 1 Aug – 3 Dec 2026:

| Channel | Label | Amount | Window | Old rule | New rule | Δ |
|---|---|---:|---|---:|---:|---:|
| benefitpay | Fee | 41,757 | 01 Jul – 31 Jul | 0 | 0 | 0 |
| card | Processing fee | 35,038 | 01 Jul – 31 Jul | 0 | 0 | 0 |
| card | Processing fee | 43,771 | 01 Aug – 17 Sep | 43,771 | 43,771 | 0 |
| card | Processing fee | 9,300 | 17 Sep – 30 Sep | 9,300 | 9,300 | 0 |
| card | Processing fee | 20,000 | 01 Oct – 31 Oct | 20,000 | 20,000 | 0 |
| card | Processing fee | 17,800 | 01 Nov – 30 Nov | 17,800 | 17,800 | 0 |
| delivery | Fixed fee | 18,630 | 16 Jul | 0 | 0 | 0 |
| delivery | Fixed fee | 24,462 | 01 Jul – 31 Jul | 0 | 0 | 0 |
| delivery | Commission | 13,300 | 01 Jul – 02 Aug | 0 | 0 | 0 |
| delivery | Commission | 180,000 | 01 Aug – 01 Dec | 0 | 0 | 0 |
| | **Total reaching the P&L** | | | **90,871** | **90,871** | **0** |

**Every delta is zero. The profit figure does not move.**

And 90,871 is exactly the "other fees 90,871" line in the audited −749.464
breakdown, which independently confirms that breakdown:

```
revenue 4,697,219 − COGS 1,480,274 − expenses 3,310,280
− delivery fees 269,380 − other fees 90,871 − losses 121,779
+ other P&L (−174,099)                        = −749,464 fils
```

### So where did 167.666 come from, and what does it actually mean?

**167,666 = 125,909 card + 41,757 BenefitPay = every card and BenefitPay fee
ever recorded.** Three separate things were true of it, and I collapsed them
into one wrong claim:

1. **It was never invisible.** The old rule excluded `delivery` only, so card
   and BenefitPay fees always reached the P&L. My "invisible to the P&L" line
   belongs to the **delivery** 236,392, not to this.
2. **90,871 of it is inside the audited window** and already reduced the
   −749.464. The remaining **76,795** (BenefitPay 41,757 + card 35,038) is
   **July's**, outside the window — it reduced July, before and after.
3. **Its one real significance is the deploy-order hazard.** New code on an
   unmigrated database sees `fee_kind = null`, `feeReachesPl` returns false, and
   *all* of it drops out: 90,871 missing from the audited window, 167,666 across
   all time. That is still the reason the maintenance window is mandatory — the
   hazard is real, its size in the audited period is 90.871 BHD, not 167.666.

### Expected post-migration profit, 1 Aug – 3 Dec

**−749,464 fils (−749.464 BHD). Unchanged.** Nothing in the pending migrations
moves it:

| Candidate | Moves profit? | Why not |
|---|---|---|
| `20260809` fee kinds | **No** | P&L-neutral on the conservative backfill, proven above |
| B4-4 apportionment | **No** for this period | Changes *which month* a straddling fee lands in; the period total is identical. All ten windows happen to sit inside single months bar two July ones that fall outside the window entirely |
| `20260815` net sales rename | **No** | A label. The number is the same |
| `20260728` three dates | **No** | The P&L keys on `recognised_on`, which is the renamed `spent_on` — same value |
| Pagination (already deployed? **no**) | **Yes — this is the one** | The +638.472 the app shows today becomes −749.464. That change is the Phase 1 code, not a migration |
| `20260810` allocations | **No** | Receivables and the balance sheet, not the P&L |

**The one figure that does change on deploy is profit itself, from +638.472 to
−749.464, and it changes because of pagination.** The fee work is neutral.

### What *would* move it, and must not be done blind

Re-typing the 180,000 Talabat row from `order_commission` to `subscription`
would put the whole 180,000 into the window (its 01 Aug – 01 Dec span sits
entirely inside it), taking profit to **−929.464**. Do not do it without the
statements, and the evidence says it is not a clean subscription:

- Talabat already accrues **264,856** of per-order commission (772,440 gross at
  31% + 100 fils × 254 orders — verified to the fil against `settlements`).
  Treating the 180,000 as commission too would double-count, which is exactly
  why `order_commission` on delivery is excluded.
- A 25 BHD/month subscription across 01 Aug – 01 Dec is **100,000–125,000 fils**
  depending on how the months are counted. The row is **180,000**. So
  **55,000–80,000 of it is something else.**

The right move is therefore not to reclassify the row but to **split** it once
the Talabat statements are in hand — one `subscription` entry for the verified
monthly charge and the remainder typed for what it turns out to be.
`platform_invoices` plus per-kind fee entries supports exactly that, and the
staging rehearsal below exercises it.

---

## 5. The pending migrations — twenty approved, plus four added since

**Count confirmed against production, read-only:** 37 applied in production, so
the twenty you approved are `20260727` through `20260815`, with no gaps and no
duplicate version numbers.

**Four more now sit after them, and you have not seen them before.** They were
added by this review, by the staging rehearsal, and by the count-atomicity work
you asked for afterwards — each because something you asked for turned it up.
None changes a financial figure; the first is tooling for a requirement you set,
the next two are security fixes, the last is the atomicity you asked for.

| # | Migration | Why it exists | Changes a figure? |
|---|---|---|---|
| 21 | `20260816_allocation_backfill` | A previewable, re-runnable allocation pass with a runtime assertion that the cash ledger does not move. From your "ensure it does not create duplicate bank movements" | No — `20260810` has already done the allocating; this can see what it did and finish anything left |
| 22 | `20260817_definer_search_path` | The `is_owner()` / `is_pos_manager()` privilege escalation | No |
| 23 | `20260818_worker_view_grants` | Four views readable and writable without signing in | No |
| 24 | `20260819_atomic_count_approval` | Approving, reverting and correcting an inventory count each in ONE transaction. From "a failed approval must not leave partially adjusted inventory, inconsistent ledgers or duplicate adjustments on retry" | No — it changes how the same arithmetic is written, not what it computes |

So **24 written since `20260726`**, of which 20 are the approved set unchanged
— but only **one of them, `20260819`, is still pending**: production applied
the other 23 before this review was written, which I had wrong until
2026-12-08. See the correction at the top. All 61 replay
cleanly from an empty cluster (`scripts/dev-db.sh reset`: "Replayed 61
migrations into rushos", 41 tables in `public`), which is the rollback-safety
test that matters most: the repo is the schema.

| # | Migration | What it does | Rename? | Backfill? | Destructive? |
|---|---|---|---|---|---|
| 1 | `20260727_expense_edit` | `expense_edits` + `apply_expense_edit` | — | — | No |
| 2 | `20260728_expense_three_dates` | `recognised_on` / `due_on` / `paid_on` | **Yes** | **Yes** | No |
| 3 | `20260729_idempotency_and_references` | keys + `reference`, partial unique indexes | — | — | No |
| 4 | `20260730_atomic_cash_transfer` | `transfer_register_to_bank` | — | — | No |
| 5 | `20260731_expense_audit_integrity` | revoke + raise trigger | — | — | No |
| 6 | `20260801_optional_cash_count` | `cash_counted_fils` nullable | — | — | No (widening) |
| 7 | `20260802_atomic_closing_approval` | `approve_daily_closing` | — | — | No |
| 8 | `20260803_dated_balance_check` | as-of expected balance | — | — | No |
| 9 | `20260804_inventory_cost_history` | cost history table | — | **Yes** | No |
| 10 | `20260805_atomic_purchase_edit` | `apply_purchase_edit` | — | — | No |
| 11 | `20260806_cost_restatement` | restatement engine | — | — | No |
| 12 | `20260807_settlement_dates` | `sales_date` on settlements | — | **Yes** (0 rows) | No |
| 13 | `20260808_delivery_rate_history` | rate snapshots + `platform_rate_on` | **Yes** | **Yes** | No |
| 14 | `20260809_platform_fee_kinds` | `fee_kind` + `platform_invoices` | — | **Yes** | No |
| 15 | `20260810_settlement_allocations` | allocations + `allocate_settlement_payment` | **Yes** | **Yes** | No |
| 16 | `20260811_opening_balances` | `account_opening_balances` | — | — | No |
| 17 | `20260812_owner_capital` | typed capital movements | — | — | No |
| 18 | `20260813_bank_reconciliation` | reconciliation tables | — | — | No |
| 19 | `20260814_period_lock` | `period_locks` + enforcement triggers | — | — | No |
| 20 | `20260815_net_sales_rename` | `gross_sales_fils` → `net_sales_fils` | **Yes** | — | No |

### Compatibility

Every migration is **additive except the four renames**. No table is dropped, no
column is dropped, no row is deleted. The renames are the whole compatibility
story, and they are why §7 uses a maintenance window.

One more compatibility item, and the reason the progress file counts **five**
schema-shape changes where this review counts four renames: `20260801` makes
`cash_counted_fils` nullable. That is a **retype, not a rename**, and it is a
**widening** change, so old code keeps working — it just never writes NULL. It
needs no window of its own.

### Data preservation

- **No `DELETE` and no `DROP TABLE`/`DROP COLUMN`** in any of the twenty.
- `original_cogs_fils` is written once and never overwritten, so the original
  historical cost survives any number of restatements.
- `20260809`'s `CHECK` has a subtlety that was caught by its own test:
  `fee_kind IS NOT NULL AND fee_kind IN (…)` is load-bearing, because
  `NULL IN (…)` evaluates to `NULL` and **Postgres accepts a row whose CHECK is
  NULL**. Without the explicit null test, the one case the constraint exists to
  catch would have been the one case it let through.
- `platform_invoices → settlement_payments` is `ON DELETE SET NULL`, not
  `CASCADE`: deleting a mistyped invoice must not delete the real charges
  recorded against it.
- Invoice status is **derived** from its lines, never stored. A stored status that
  disagrees with its own lines is worse than no column.

### Backfill correctness — measured against production, read-only

| Migration | Rows affected | Verified |
|---|---|---|
| `20260728` `paid_on` | 40 expenses, **23 get a `paid_on` that differs from `recognised_on`** | Reads each expense's own movement date; the arrears case differs by up to 12 weeks. The naive version was proved to fail |
| `20260804` cost history | 206 purchase items + 9,710 usage rows | Reconstructs what is derivable; marks the rest pre-history |
| `20260807` `sales_date` | **0 settlements need it** | Already correct; the migration is a no-op on live data |
| `20260808` rate snapshots | 284 delivery lines get `accrued_fee_fils`; `commission_bps` / `fixed_fee_fils` stay **NULL** on history | **Corrected after the rehearsal** — I first wrote that these lines get rate snapshots. They do not, and cannot: the platform's rate at the time was never recorded, and a line's single fee figure cannot be split back into a percentage and a per-order fee without inventing one of them. What is backfilled is the fee that was actually accrued, which is the number the reports need. A NULL rate on a historical line means "not recorded", honestly; lines accrued from now on carry both |
| `20260808`/`20260810` dates | 10 commissions, 177 payouts already dated | Both no-ops |
| `20260809` `fee_kind` | delivery Commission 193,300 + Fixed fee 43,092 → `order_commission`; card Processing 125,909 + BenefitPay Fee 41,757 → `processing` | Simulated read-only. Delivery total = **236,392**, matching the roadmap, and it stays out of the P&L exactly as before. Card/BenefitPay **167,666** also reaches the P&L exactly as before — the migration is **P&L-neutral**; see §4a |
| `20260810` `retired_fils` | **560 settlements get 0** | Correct: nothing has been allocated yet. This is the value that makes the §9 pass necessary |

**The `fee_kind` backfill is deliberately conservative.** An unlabelled delivery
fee is left as `order_commission` — the reading that **preserves today's P&L
exactly**, because a migration must not silently move a closed month. The
unsafe direction would have been to guess `other` and move September.

### Rollback safety

Honest answer: **there are no down-migrations, and I did not write any.** The
Supabase CLI does not run them, and a hand-written down-migration that has never
been executed is a liability, not a safety net. Rollback is therefore
**restore-from-backup**, which is why §7 makes the pre-migration backup a
blocking step with a verified restore path.

What makes that acceptable:

- All 57 migrations replay from empty, so the repo can rebuild the schema.
- Nothing is destructive, so a failed migration leaves data intact.
- `supabase db push` applies by **version number**, not checksum, and it wraps
  each migration in a transaction — a failure rolls that migration back.
- One file needs mentioning: `20260625_seed_and_complimentary.sql` was edited
  after it had already been applied to production. Normally that is a hazard.
  Here the entire changed block sits behind
  `IF EXISTS (SELECT 1 FROM suppliers WHERE name = 'Awal Dairy') THEN RETURN;`,
  so production short-circuits it, and because `db push` matches on version
  rather than content it will not re-run anyway. Verified both ways.

---

## 6. Final production build result

```
npm run typecheck   clean
npm run lint        0 errors, 3 warnings (all pre-existing)
npm run test        703 tests in 67 files — all pass
scripts/dev-db.sh test   214 SQL cases in 19 files — all pass
                         (after a full reset replaying all 57 migrations)
next build          ✓ Compiled successfully — 92 pages generated
```

The build runs with placeholder Supabase env vars in this container; the only
build-time warnings are Google-font fetches, which are warnings and not errors.

---

## 7. Supabase integration testing, backup, migration and deployment

> **Update, 2026-12-06 — stage 1 is now tooled and rehearsed.** Everything in
> stage 1 below has been automated and run end to end against a
> production-shaped database: `scripts/staging.sh`
> (`rehearse | migrate | verify | allocate-preview | corrections |
> backup-restore | cap-check | anon-probe | restore-check`), with 35
> verification checks, a
> backup/restore check, a PostgREST row-cap check and an unauthenticated-access
> probe. The owner-facing steps — what you create,
> what you hand over and what you click — are in
> **`docs/audit/STAGING-SETUP.md`**, which supersedes the prose of stage 1 here.
> The rehearsal found two security defects — a **privilege escalation in
> `is_owner()` / `is_pos_manager()`** (`20260817`) and **four views readable and
> writable by unauthenticated callers** (`20260818`) — both now fixed; see §3's
> Security subsection.
> What still needs a real Supabase project: PostgREST's 1,000-row cap, JWT
> authentication, Postgres 17.x, and an end-to-end run of the app.

### Stage 0 — before you book the window (no downtime, do this first)

1. **Choose the window.** Outside trading hours. Budget 15 minutes of downtime
   and an hour of your attention.
2. **Confirm the Supabase plan's backup situation.** Point-in-time recovery is
   not on every plan. If PITR is not available, the manual dump in stage 2 is
   your only rollback, so it is not optional.
3. **Decide who is on call.** If the verification in stage 5 fails, someone has
   to make the restore decision.

### Stage 1 — full Supabase integration testing (the outstanding requirement)

This is the gap that `scripts/dev-db.sh` cannot close: no PostgREST, no
Auth/JWT, Postgres 16 not 17.6. It must be done against a real Supabase project
before the live one.

1. **Create a staging Supabase project** on the same Postgres major version as
   production (17.x).
2. **Seed it from a production dump**, taken read-only:
   ```bash
   supabase db dump --db-url "$PROD_DB_URL" -f prod-snapshot.sql
   ```
   This is a read. It writes nothing to production.
3. **Apply all 57 migrations** to staging and confirm it reaches the same schema:
   ```bash
   supabase db push --db-url "$STAGING_DB_URL"
   ```
4. **Generate types from staging**, which is what `npm run db:types` should read
   from now on.
5. **Run the app against staging** with real Auth. Sign in as each of the three
   roles and walk the paths that the plain-Postgres harness could not reach:
   - **Owner:** Profit (both costing bases), Money Overview, Cash Flow, a
     restatement preview → apply → reverse, a bank reconciliation, a period
     lock then an attempted backdated write, Losses, Inventory Insights.
   - **POS manager:** items with cost, products and recipes, POS mapping and an
     import. Confirm Money, EOD, settlements, expenses and profit are **not
     reachable** — by URL, not just by nav.
   - **Worker:** an EOD with a cash count, an EOD **without** one, a purchase, a
     waste entry, a complimentary log, a cash-out. Confirm **no** balance or
     profit figure appears anywhere.
6. **Specifically exercise what only PostgREST can show you:** the 1,000-row cap.
   Open Profit over the full period on staging and check COGS against a direct
   SQL recomputation. This is the one test the local harness structurally cannot
   run, and it is the defect Phase 1 existed to fix.
7. **Test the idempotency path through the real stack**: double-submit a payout
   and confirm one row; then record two genuinely distinct payouts of identical
   amount and date and confirm **both** survive.
8. **Sign off stage 1 in writing** before booking the window.

### Stage 2 — backup (blocking)

1. **Enable or confirm PITR** in the Supabase dashboard if your plan has it.
2. **Take a manual logical dump** regardless:
   ```bash
   supabase db dump --db-url "$PROD_DB_URL" -f rush-prod-$(date +%Y%m%d-%H%M).sql
   ```
3. **Also dump data separately**, so a schema-only mistake is recoverable:
   ```bash
   supabase db dump --db-url "$PROD_DB_URL" --data-only -f rush-prod-data-$(date +%Y%m%d-%H%M).sql
   ```
4. **Prove the backup restores.** Load it into a scratch Supabase project or a
   local cluster and run a row count on `expenses`, `settlements`,
   `inventory_usage`, `daily_closings` and `cash_movements`. An untested backup
   is not a backup.
5. **Record the pre-migration figures** you will verify against afterwards —
   accrued 5,601,391 / received 4,666,062 / fees that settle 167,666 /
   genuinely outstanding **767,663**; profit for 1 Aug–3 Dec = **−749,464**
   (unchanged by the migrations — §4a); register −41,429; bank −247,407. Write
   them down.

### Stage 3 — maintenance window: migrate

1. **Put the app into maintenance** (Vercel: a maintenance deployment or a
   protection bypass; the point is that no worker submits during the window).
2. **Confirm no session is mid-EOD.** A closing approval in flight during a
   rename is the worst case.
3. **Apply the pending migration — just `20260819` (see the correction at the
   top of this document; the other 23 are already live):**
   ```bash
   supabase db push --db-url "$PROD_DB_URL"
   ```
4. **Watch for the first failure.** Each migration is transactional, so a failure
   rolls that one back and stops the run. If one fails: stop, do not retry
   blindly, read the error, and decide restore-or-fix with the person on call.
5. **Confirm 61 applied:**
   ```bash
   supabase migration list --db-url "$PROD_DB_URL"
   ```
6. **Confirm `20260819`'s five functions exist**, because the new code calls
   three of them on every count approval and correction and will fail without
   them:
   ```bash
   psql "$PROD_DB_URL" -c "SELECT proname FROM pg_proc WHERE proname IN
     ('apply_count_approval','apply_count_edit','revert_count_stock',
      'check_count_guard','apply_count_plan_lines') ORDER BY proname"
   ```
   Expect all five, and expect **all five** to be callable by `authenticated`:

   ```bash
   psql "$PROD_DB_URL" -c "SELECT proname,
     has_function_privilege('authenticated', oid, 'EXECUTE') AS callable
     FROM pg_proc WHERE proname IN
     ('apply_count_approval','apply_count_edit','revert_count_stock',
      'check_count_guard','apply_count_plan_lines') ORDER BY proname"
   ```

   `check_count_guard` and `apply_count_plan_lines` are *internal* by intent
   and the migration revokes them from `PUBLIC` to say so — but they must still
   be callable, because the entry points are caller-rights rather than
   `SECURITY DEFINER` and Postgres checks `EXECUTE` on a nested call against the
   caller. A `callable` of `f` on any of the five means count approval will fail
   with "permission denied for function". RLS, not the grant, is what keeps a
   worker out; see the second correction at the top.

### Stage 4 — deploy

1. **Regenerate types against production** now that the schema matches:
   `npm run db:types`
2. **Deploy the branch** to Vercel.
3. **Wait for the deployment to be live** before lifting maintenance.

### Stage 5 — verify before reopening

Run these and compare against the figures from stage 2.5:

1. **Profit, 1 Aug – 3 Dec, must still read −749.464 BHD.** If it moved, the
   migration moved a closed month and you stop.
2. **The fee line must be unchanged.** Recorded fees for 1 Aug – 3 Dec must read
   **90,871 fils** before and after. If this moves, something re-typed a fee and
   you stop. (It is *not* expected to get 167.666 BHD worse — see §4a.)
3. **Delivery commission must be unchanged.** `20260809` must not move it.
4. **Register and bank balances unchanged** (−41.429 / −247.407). No migration
   touches the ledger.
5. **Open one expense and confirm all three dates** are populated, and that 23 of
   them show a `paid_on` different from `recognised_on`.
6. **Open an inventory item's cost breakdown** and confirm the running average
   reconciles.
7. **Open the most recent approved stock count** and confirm its lines, its
   values and its total read exactly as they did before the deploy. `20260819`
   changes how an approval is *written*, not what it computes, so a count that
   was already booked must not move by a single fil.
8. **Approve one small stock count end to end** — ideally a one- or two-item
   count you create for the purpose — and confirm the shelf, the cost history
   row and the usage row all appear. This is the one new code path that cannot
   work at all without `20260819`, so it is the check that proves the migration
   and the deploy are in step.
9. **Sign in as a worker** and confirm no financial figure is visible.
10. **Lift maintenance.**

### Stage 6 — after reopening (no downtime)

1. **Watch the first EOD** a worker submits end to end.
2. **Re-run the allocation preview** (§9 step 2.4). It should find nothing left
   to place.
3. **Do not run the Part A corrections yet.** They are a separate, approved
   operation — §8 and §9.
4. **Keep the backup** until you have a clean month-end.

### What I will not do without a separate instruction from you

Apply a production migration, modify a production record, merge this branch,
deploy, or run any Part A correction.

---

## 8. Which historical errors the software fixes by itself, and which do not

### Corrected automatically the moment the code deploys — no data operation

These were **reporting** defects. The underlying rows were always right.

| Error | Size | Fixed by |
|---|---|---|
| COGS and losses truncating at 14 August | **1,387.936 BHD** of reported profit | Phase 1 pagination. Profit goes from +638.472 to −749.464 |
| `pos_sales_rows` truncating at 1,000 of 2,728 | per-product attribution | Phase 1 |
| Fees landing wholly in the month their period *ended* | month-boundary distortion, and the whole-period total unchanged | `fee-apportionment.ts` / B4-4 |
| Lifetime figures shown in period-looking tables | all Money and Delivery pages | B4-4 date filters |
| Delivery "Report" tab reading dead columns, Received 0.000 | the whole tab | Phase 8 |
| "Gross sales" that was really net | a label on every report | `20260815` |
| Expiry alerts generated and never rendered | 10 lots inside the window today | B6-4 |
| Expiry window computed in UTC, 3 hours behind the shop | a one-day error between 00:00 and 03:00 | B6-4 |
| `complimentary` / `waste` comparing `timestamptz` to naive dates | a 3-hour window shift | B5-3 |
| Break-even contradicting the profit beside it | September was 195.547 out | B6-3 |
| Backdated balance check measured against today's balance | any backdated check | `20260803` |
| Missing COGS / incomplete closings never flagged | silent gaps | B5-3 |

### Corrected automatically, but only for activity from the deploy forward

The mechanism is right; it does not reach backwards.

| Error | What still needs doing |
|---|---|
| Commission accrued from the live rate and never recomputed | Rate snapshots apply to new EODs. Correcting the Beanz history needs the **recompute-for-a-period** action run with a preview — a deliberate owner action, not automatic |
| Commission accrued from the live rate and never recomputed | Rate snapshots apply to new EODs. Correcting the Beanz 12.5%-vs-10% history needs the **recompute-for-a-period** action run with a preview, which is a deliberate owner action, not automatic |
| Keeta and Beanz seeded at 0% / 0 fee | Their early sales booked zero commission. Same recompute action, same deliberate choice |
| Expense with no payment method and no balance shown | Cannot recur. The September error itself is a data correction — A1 |

### Needs a manual data correction — Part A, awaiting your approval

| # | Correction | Effect |
|---|---|---|
| A1.1 | 2026-09-26 electricity 99,500 recorded as Cash, actually paid from the bank | register **+99,500**, bank **−99,500** |
| A1.2 | 2026-09-12 withdrawal 20,000 approved with zero movements | register **−20,000** |
| A1.3 | The two 24.565 card payouts of 2026-11-24 | **Nothing — both genuine, retained** |
| A2 | 33 days with `cash_counted_fils = 0` | **Per-day decision by you.** 31 also have zero cash sales (a genuine empty-till count is plausible, and they alone generate +1,246,133 of variance); **2 recorded zero against non-zero cash sales** and are the likely omissions. Only the days you mark become NULL. A legitimate zero stays 0 |
| A3 | A 250.000/month salary filed under "Rent" | **1,250.000 BHD** moves between categories. Totals do not change |
| — | ~~The 177 unallocated historical payouts~~ | **No longer a manual correction.** `20260810` allocates them; receivables go from ~5,520.729 to **767.663** automatically |

After A1: register **+38.071**, bank **−346.907**. The register reconciles to the
fil from recorded movements alone — `558,200 + 517,060 − 99,500 − 526,165 −
491,024 = −41,429`, then the two corrections. **No opening balance is created and
no plug figure is posted.**

### Needs information I do not have

| # | Investigation | Blocked on |
|---|---|---|
| A4.1 | BenefitPay: 284.488 gross accrued, **36.900 ever received, nothing since 2026-07-31** | A bank statement from 2026-09-17 |
| A4.2 | Card: 4,236.975 accrued vs 3,827.339 received | The same statement |
| A4.3 | 2026-09-17 bank write-off **171.771 BHD** ("170 bhd old brazil beans bill"), currently inside September's P&L with `affects_pl = true` | The same statement |
| A4.4 | Three zero-cost purchases dated 2026-12-04, status `needs_review` — Fresh Milk 11,400 ml, Whipping cream 5,000 ml, Saudi IceCream 4,000 ml | **Enter the real costs before approving.** Approving adds 20,400 units at zero and wrecks Fresh Milk's weighted average, the second-largest COGS item. The new validator now blocks zero-cost receipts, so this cannot recur |

### Data-quality errors the software flags but will not silently change

The B3-1 entries — Fairy Dish Soap entered as 400 pieces, Arwa Water at 13.472
and 490.000 per piece, Condensed Milk at 9.892/ml — are now **highlighted** in
the cost breakdown. Correcting them is a reversing-and-replacing purchase edit
you make deliberately, optionally followed by a restatement for the affected
period. Restating every divergent item would improve the result by **23.207 BHD**
— real, and not the cause of the loss.

---

## 9. Identifying and reconciling missing historical payouts and platform charges

### What the numbers say today (production, read-only)

| Channel | Accrued | Received | Gap | Fees recorded | Since 1 Dec | Last payout |
|---|---:|---:|---:|---:|---:|---|
| Card | 4,236,975 | 3,827,339 | **409,636** | 125,909 | 80,760 | 2026-11-30 |
| Delivery | 1,079,928 | 801,823 | **278,105** | 236,392 | 40,726 | 2026-12-02 |
| BenefitPay | 284,488 | 36,900 | **247,588** | 41,757 | 3,050 | **2026-07-31** |
| **Total** | **5,601,391** | **4,666,062** | **935,329** | **167,666** | | |

The gap column is accrued − received. The **true receivable is 767.663 BHD**:
167,666 of that gap is fees the providers kept, which settle a day on a channel
that accrues gross rather than remaining owed (§2a). The 5,520.729 the Money
Overview reports today is simply what an unallocated ledger looks like, and
`20260810` fixes it without an owner data operation.

**Read the three gaps differently, because they are three different problems:**

- **Card, 409.636.** Mostly timing — the last payout was 30 November and 80.760
  accrued since 1 December. The residual after recent days is the part that needs
  the statement.
- **Delivery, 278.105.** Note this gap is measured on **net** accruals, so the
  236,392 of recorded commission is **already** reflected and must not be
  subtracted again. Jahez has never paid at all (10.385 outstanding).
- **BenefitPay, 247.588.** The real problem. Only 3.050 has accrued since 1
  December, so this is not timing. Either the rail has genuinely not paid since
  July, or receipts reached the bank and were never entered. **Do not post
  anything here until the statement settles it.**

### The reconciliation procedure

**Step 1 — get one bank statement covering 2026-09-17 to today.** Everything in
A4 turns on it. Without it, any allocation of the BenefitPay gap is a guess.

**Step 2 — check the allocation, which the migration does for you.** Not a
one-off pass you have to approve: `20260810` replays all 177 payouts and the six
additional fee entries, oldest-first, as part of applying the schema. What you
do is *verify* it, and `20260816` is the tool:

1. **Before applying anything to production**, on staging, run the preview:
   `select * from run_settlement_allocation_backfill(false)`. It runs the real
   allocation and rolls it back, so what it prints is exactly what will happen.
2. Read the per-payment plan. Each row gives the payment, what it placed, how
   many accrued days it retired, and anything it **could not place**. An
   unplaced remainder is a finding — an accrual is missing, a payment is a
   duplicate, or a platform paid ahead. It is reported, never absorbed.
3. Check the totals land on the table in §2a: card 283,727, delivery 278,105,
   BenefitPay 205,831, total **767,663** genuinely outstanding. If they do not,
   stop.
4. After the production migration, run the preview again. It should find
   **nothing left to place** — proving `20260810`'s own block completed. If any
   payout was recorded in the gap between the backup and the deploy, this is
   what catches and places it, with the money guard active.

FIFO is the honest default because no platform reference ties a payout to its
days — `reference` exists now, but these 177 predate it. **From the deploy
forward, record the platform's own reference on every payout** and this
reconstruction never has to be done again.

**Step 3 — reconcile charges against platform invoices.** `platform_invoices`
now exists precisely for this question. For each platform, enter the monthly
statement total, then compare against the typed fee entries pointing at it:
"Talabat billed 180.000, I have recorded 155.000, 25.000 is missing." That was
unanswerable before.

**Step 4 — re-type the charges that were never commission.** The conservative
backfill left every unlabelled delivery fee as `order_commission`. Your Talabat
25 BHD/month subscription is **not** a per-order commission, and until it is
re-typed as `subscription` it reduces profit by nothing. This is the step that
actually moves Talabat's real cut — not the migration.

**Step 5 — correct the commission accruals that used the wrong rate.** Beanz was
set to 12.5% but 421,929 of gross accrued at exactly 10.00%. Run
recompute-for-a-period with the preview, and check the delta against the rate
history before applying.

**Step 6 — settle A4.3.** The 171.771 write-off of 2026-09-17 sits inside
September's P&L. If the statement shows it was a real payment, it is not a
write-off and September changes.

**Step 7 — lock the period** once each month reconciles, so it cannot silently
move again. `20260814` enforces that with triggers on the tables, not in the UI.

### What I need from you to do any of it

Explicit approval for Part A, plus the bank statement. Steps 2 and 4–6 write to
production. Nothing happens until you say so.

---

## 10. Remaining limitations and risks

### Risks at deployment

| Risk | Severity | Mitigation |
|---|---|---|
| **Four renames break whichever side is behind** | **High** | Maintenance window, §7 stage 3–4. Do not split migrate and deploy |
| **New code on an unmigrated DB silently drops every card/BenefitPay fee** | **High** | Same window — 90,871 inside the audited period, 167,666 all time. This one fails *quietly*, which is why the window is not optional |
| No down-migrations | Medium | Nothing is destructive; backup with a **verified** restore, §7 stage 2 |
| 20 migrations in one run | Medium | Each is transactional; stop on the first failure, do not retry blindly |
| `20260625` was edited post-apply | Low | Guarded by an `IF EXISTS … RETURN`; `db push` matches on version. Verified both ways |
| Types generated from the dev cluster | Low | Regenerate against production after stage 3 |

### Risks after deployment

| Risk | Severity | Mitigation |
|---|---|---|
| Allocation is a FIFO *reconstruction*: no record ties a payout to its days | Medium | Preview it on staging first (§9 step 2); unplaced remainders are reported, not absorbed. Record the platform's reference on every payout from now on |
| BenefitPay's 247.588 is unexplained | **High** | Blocked on the bank statement. Post nothing |
| The three zero-cost purchases are still pending | Medium | Enter costs before approving. The validator now blocks new ones |
| Talabat's real cut is still understated | Medium | §9 step 4 — re-type the subscription |
| Beanz accruals still at 10% not 12.5% | Medium | §9 step 5, with preview |
| A1's register/bank errors are still in the data | Medium | Part A, awaiting approval |
| 1,250.000 still filed under "Rent" | Low | Totals are right; only the breakdown is wrong |

### Verification limitations, stated rather than papered over

1. **No end-to-end run against production.** That needs app credentials I do not
   hold and must not request. The chain is covered in parts — the profit formula
   independently in SQL, the pagination helper at 9,651 rows in unit tests,
   `profit.ts`'s arithmetic by its own tests — but not as one run.
2. **The 1,000-row PostgREST cap is not reproduced locally.** No PostgREST in the
   harness. §7 stage 1.6 is the test that closes this, and it can only be done on
   a real Supabase project.
3. **RLS is tested by setting `request.jwt.claim.sub`, not with real JWTs.** The
   policies are exercised; the Auth integration is not. §7 stage 1.5.
4. **Postgres 16 locally against production's 17.6.** No incompatibility is known
   in what is used, but it is not the same engine.
5. **No Storage, Realtime or Edge Functions** in the harness. Nothing built uses
   them.
6. **Full Supabase integration testing remains outstanding.** It is the one
   requirement from the roadmap that is still open, and §7 stage 1 is written to
   close it.

### Functional limitations by design

1. **Stock can go negative** — intended, so a shortfall is visible rather than
   clamped to zero. Negative items raise alerts and are costed at
   `last_unit_cost_fils`.
2. **A line excluded from a count with stock KEPT has no ledger rows**, so a
   later whole-count void does not undo its stock change. Intended and documented.
3. **No received-date on stock**, so stock *age* cannot be answered. B6-4 reports
   days of cover instead, which is answerable exactly.
4. **Supplier price history needs supplier to be mandatory** on the purchase form
   — a worker-facing change, your call.
5. **Discount profitability is not derivable** from the data that exists.
6. **No balance sheet, so no working capital.** An invented equity roll-forward
   would be worse than the gap.
7. **Daily Closing remains the official revenue record**, Sales By Item remains
   the quantity and COGS driver. Unchanged, correctly.
8. **Packaging is still largely absent from recipes** — roughly 230–350 BHD per
   period of real cost that COGS does not see. The reporting flags it; entering it
   is catalogue work.

### The business risk the software cannot fix

Revenue fell from **1,794.313** in July to **1,002.050** in November, −44.1%.
Per trading day: 57.881 → 32.556 in October → 33.402 → 35.243, so the decline
stopped in October and has edged up since. Break-even is around **1,354.816** a
month, so November was about **195.547 short**.

Separately, **13 items hold 665.191 BHD of stock — two thirds of the shop's
1,001.148 BHD total — of which 493.480 is excess.** WhiteChoclate Powder alone is
253.223 at about 506 days of cover. That is cash on a shelf, and it is the
largest single thing within your control that no code change will move.

The accounting is now right. What it reports is a shop that is losing money, and
that is the real finding.

---

## Appendix — what is in the branch

25 commits on `claude/sharp-brown-1s3zrd`, head `592269c` plus this review.

| Phase | Commits |
|---|---|
| 1 Pagination | `b2d7a4a` |
| 2 Payment-method safety | `cc975be`, `96ca3fd` |
| 3 Expense correctness | `e7da7b7`, `6c0fff9`, + B2-4 |
| 4 Cash counting | `e68792f`, `00ecdf2` |
| 5 Historical corrections | **skipped by instruction** |
| 6 Costing foundations | `e42dee8`, `b8f8a4f` |
| 7 Restatement | `dab3b5c`, `fcb4571` |
| 8 Delivery | `7daa741`, `1b70448`, `f1b5bbd`, `1f3ee90` |
| 9 Liabilities & reporting | `63b4197`, `013ab6e`, `10d6c5e`, `57348fc`, `e59ab4b`, `a20844a`, `53969e0`, `0b16b56` |
| 10 Remainder | `a2060f3`, `5b3cdef`, `66313c5`, `0b8bfdd`, `966e7dc`, `592269c` |

Running record: `docs/audit/IMPLEMENTATION-PROGRESS.md`.
