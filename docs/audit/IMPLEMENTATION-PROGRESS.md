# Accounting remediation — implementation progress

Working state for the accounting remediation roadmap, kept in the branch so work
can resume across sessions. **Read this first when resuming. Do not re-run the
forensic audit or re-plan** — both are complete.

Branch: `claude/sharp-brown-1s3zrd`

Records implementation state and aggregate verification benchmarks only — no
transaction-level financial detail and no PII, per CLAUDE.md.

---

## Phase status

| # | Phase | State |
|---|---|---|
| 1 | Pagination (historical COGS) | **Complete** |
| 2 | Payment-method safety (B2-2, B2-3) | **Complete** |
| 3 | Expense correctness (B2-1, B2-4, B2-5) | **Complete** |
| 4 | Cash counting (B2-6) | **Complete** |
| 5 | Historical data corrections (Part A) | **Deferred** — needs separate owner approval |
| 6 | Costing foundations (B3-4, B3-3) | **Complete** |
| 7 | Cost restatement (B3-2) | **Complete** |
| 8 | Delivery platform accounting (B4) | **Complete** |
| 9 | Liabilities & reporting (B5) | **Complete** |
| 10 | Remainder (B6) | **Complete** |

## Isolated environment — now available, with limits

`supabase start` needs Docker and no daemon exists in the cloud dev container,
which is why migrations were first reported as blocked. Docker is only needed for
the **full** stack: a plain Postgres server takes real DDL, constraints,
triggers, RLS policies and transactions, and one is installed.

`scripts/dev-db.sh` (`start` / `reset` / `psql` / `rls` / `test` / `upto` /
`backfill` / `stop` / `url`)
plus `supabase/dev-shim.sql` stand one up and replay every migration.
SQL-level tests live in `supabase/tests/`.

**What it proves**, which nothing could before: migrations apply in order from
scratch; a Postgres function's writes are all-or-nothing under an injected
mid-operation failure; and RLS really stops a worker reading `cash_movements`
while the owner reads it.

**What it does not prove**, and must not be mistaken for the real thing:

- **No PostgREST**, so the 1,000-row API cap behind the Profit Report truncation
  is **not** reproduced. Pagination stays covered by unit tests.
- **No Auth and no JWT.** RLS is driven by setting `request.jwt.claim.sub` by
  hand, so it tests the policies' logic, not token handling.
- **Postgres 16 locally against production's 17.6.** Check before relying on
  version-specific behaviour.
- No Storage, Realtime or Edge Functions.

Prefer `supabase start` wherever Docker exists.

### A defect this found immediately

The migration history **could not be replayed from scratch**.
`20260621110000_inventory_unit_and_costing` makes `inventory_items.stock_unit`
NOT NULL; the later `20260625_seed_and_complimentary` inserted ten items without
it. Production never noticed, because the seed ran before the constraint existed
— but it meant nobody could build a fresh environment from this repo at all. The
seed now supplies `stock_unit` from `base_unit`, exactly as the earlier
migration's own backfill does, so production is unaffected. Fixed in `96ca3fd`.

## Standing constraints

- Production Supabase is **read-only** for the whole of development. The
  read-only MCP connector is for verification queries only.
- **No production migrations and no deployment** without separate explicit owner
  approval. Migrations are exercised against a local stack first.
- Historical data corrections (Phase 5) are **not** part of software development
  and run only on their own approval.
- Preserve the existing visual identity, navigation and daily workflows. No
  redesigns.
- Money stays integer fils; display to 3 decimals.

---

## Phase 1 — Pagination · COMPLETE

### Problem

PostgREST caps every response at `max_rows` (1000, `supabase/config.toml:18`). A
list query with no window returns the first 1000 rows **and no error**, so the
query silently becomes a sample of itself. The Profit Report summed only the
first 1000 `inventory_usage` rows, truncating COGS partway through the period.

### Scope found vs planned

The roadmap named 9 unpaged reads. A systematic scan of `src/repositories/`
found **83**. All are now bounded, and a structural guard test keeps it that way.

Tables **actively** over the cap:

| Table | Rows | Effect |
|---|---:|---|
| `inventory_usage` | 9,651 | COGS and losses truncated — the headline bug |
| `pos_sales_rows` | 2,728 | Per-product units and sales truncated in COGS attribution |

`pos_sales_rows` was a second live bug the audit had not identified. All other
tables are below the cap today (`recipe_ingredients` at 589 is the next largest),
so they were latent rather than mis-reporting.

### Changes

New:
- `src/repositories/paged.ts` — `fetchAllPaged`, `orderedById`, `PAGE_SIZE`, `DbRow`
- `src/repositories/paged.test.ts` — 9 tests
- `src/repositories/no-unpaged-reads.test.ts` — structural guard, 3 tests
- `src/services/profit-pagination.test.ts` — regression, 4 tests

Modified:
- 22 files in `src/repositories/` — every list read wrapped in
  `fetchAllPaged(() => orderedById(...))`
- `src/test-stubs/fake-supabase.ts` — `order` now really sorts (NULLs last,
  stable); `range`, `limit`, `maybeSingle` added

Migrations: **none.** Phase 1 is pure application code.

### Technical decisions

1. **Application-level pagination, not Postgres RPC for aggregates — a
   deliberate deviation from the roadmap.** RPC would need a production
   migration, which the read-only constraint blocks, and it would force the test
   stub to reimplement the balance arithmetic — weakening coverage of the most
   financially critical function in the app. Pagination is pure app code, needs
   no migration, and meets the correctness goal. RPC remains worthwhile as a
   *performance* change and should ship with the first approved migration batch.
2. **A deterministic total order is mandatory, not cosmetic.** `.range()` maps to
   SQL OFFSET/LIMIT; without a stable ORDER BY, Postgres may return rows in a
   different order per request, so pages can overlap or skip. `orderedById`
   appends `id` as a final tiebreaker after any domain ordering. Evidence it
   matters: the truncated profit figure measured **+638,472 fils** under
   insertion order but **+631,763** under `(occurred_on, id)` — the old result
   was order-dependent, which is why the bug was hard to see.
3. **The destructured variable stays named `data`** at each call site, so
   downstream mapping code is untouched and the diff stays reviewable.
4. **The test stub had to gain real ordering and windowing.** Previously `order`
   was a no-op and `range` did not exist, so pagination could only have been
   mocked, never exercised. All 183 pre-existing tests still pass with real
   sorting, so no latent ordering assumptions were being relied on.
5. **Reads that silently swallowed errors now throw.** Several call sites used
   `const { data } = await ...` with no error check; `fetchAllPaged` throws. A
   behaviour change and an improvement — a failed lookup no longer renders as a
   blank name.

### Verification

- `npm run typecheck` clean.
- `npm run lint` — 0 errors, 3 warnings (all pre-existing).
- `npm run test` — **199 passed** (183 pre-existing + 16 new), 30 files.
- **The regression test was proven able to fail.** Reverted to the capped read it
  reports COGS `173,000` against a true `1,482,091`, and losses `0` against
  `10,000` — reproducing the production shape (audited: 214,117 vs 1,480,274,
  with losses reading 0).
- **The guard test was proven able to fail.** Introducing an unpaged read makes
  it fail naming file, line, function and table.
- **Benchmark recomputed independently from live data**, not asserted as a
  constant (roadmap requirement 6). Filters were checked line-by-line against the
  repository functions, including `status <> 'voided'` on settlements, which
  changes nothing (zero voided rows in the period):

  | Component | Fils |
  |---|---:|
  | Revenue | 4,697,219 |
  | COGS | −1,480,274 |
  | Expenses | −3,310,280 |
  | Delivery fees | −269,380 |
  | Other fees | −90,871 |
  | Losses | −121,779 |
  | Other P&L | −174,099 |
  | **Net** | **−749,464 (−749.464 BHD)** |

  The same formula over the capped read yields **+631,763**. The corrected figure
  matches the audited benchmark exactly.

### Outstanding / known gaps

- **No end-to-end run of the application against production.** That needs app
  credentials not held here, and which must not be requested. The chain is
  covered in parts — the formula independently in SQL, `fetchAllPaged` at 9,651
  rows in unit tests, and `profit.ts`'s arithmetic by the pre-existing
  `profit.test.ts`. A true end-to-end check belongs in the isolated environment
  once one is seeded.
- **Performance not measured.** `inventory_usage` now costs ~10 sequential
  round trips for a full-period report. Acceptable at this scale and correct,
  but if the Profit page feels slow, fetch page 1 with `count: "exact"` and
  request the remainder in parallel, or revisit the RPC option above.
- 3 pre-existing lint warnings left untouched (unused `_reviewedBy`,
  `_receivedBy`, `_cols`).

---

## Phase 2 — Payment-method safety · COMPLETE

### Problem

Two defects, one cause: nothing on screen said where money was about to come
from, and nothing stopped a movement being orphaned from the record that
created it.

1. **A wrong default silently routed a payment.** `expense-form.tsx` opened on
   `"Cash"`. 39 of the 40 expenses ever recorded were bank transfers, so the
   default was wrong almost every time. On 2026-09-26 a 99.500 BHD electricity
   bill was saved with it untouched and came out of a till holding 55.856 BHD.
   The register was positive every day before and negative every day after.
   **The routing rule was correct** — `method` and `account` agree on all 40
   expenses, and an unknown method falls back to the bank, not the till. The
   default was the defect, and the silence around it.
2. **`removeCashMovement` deleted any movement by id**, with no `source_type`
   guard. A movement posted by an expense, purchase payment, settlement or
   cash-out could be deleted from the Cash Log while its parent record went on
   claiming the money had moved. This is the shape of the missing 20.000 BHD
   cash-out debit.
3. **A register→bank transfer wrote two untagged legs.** Deleting one left the
   register and the bank permanently disagreeing, with nothing recording that
   they should match.

### Changes

**New — the shared vocabulary**

- `src/lib/calculations/payment-accounts.ts` — the single source of truth for
  method→account routing, used by both the server (posting the movement) and the
  forms (saying which account is about to be debited). Two copies that drifted
  would show one account and debit another, which is exactly the failure being
  fixed. `methodToAccount`, `accountLabel`, `methodOptionLabel`,
  `projectedBalanceFils`, `accountWouldOverdraw` (the account-keyed primitive)
  and `wouldOverdrawRegister` (method-keyed, delegating to it).
- `src/features/money/account-balance.tsx` — `AccountBalanceLine`
  ("Register (cash): 55.856 → −43.644 BHD", signed delta so it serves money-in
  too) and `OverdrawNotice`. Extracted because five surfaces move money out of
  these two accounts and they must all say it identically.

**Services and API**

- `src/services/money.ts`
  - points at `payment-accounts.ts` instead of keeping its own copy of the rule;
  - `removeCashMovement` reads the movement first and **refuses** any that
    carries a `source_type`, naming the owning record (`describeSource`). An
    unrecognised source type is refused too — failing open would reopen the hole
    for every source added later;
  - `transferToBank` gives both legs one shared `crypto.randomUUID()` tagged
    `TRANSFER_SOURCE_TYPE = "cash_transfer"`, and compensates the first leg if
    the second fails;
  - new `removeCashTransfer(db, transferId)` — the only way to undo a deposit,
    since the Cash Log now refuses either leg alone;
  - new `getAccountBalances(db)` so server pages can read both balances without
    a page reaching into `src/repositories/` (layering rule);
  - `markRecurringPaid` takes an optional `method` for *this* payment, and now
    dates the cash-out with `todayInBahrain()` instead of the UTC date.
- `src/repositories/cash-movements.ts` — new `getCashMovement` (`maybeSingle`).
- `src/lib/validators/money.ts` — `recurringPaySchema` gains optional `method`.
- `src/app/api/money/recurring/[id]/pay/route.ts` — passes it through.

**Forms — every path that moves money out of an account**

| Surface | What changed |
|---|---|
| `features/money/expense-form.tsx` | No default method (`NO_METHOD`); save blocked until one is chosen; `todayInBahrain()` instead of the UTC date; overdraw panel + "Save anyway" |
| `features/money/payment-method-field.tsx` | New field: placeholder option, account named in every option, projected balance, overdraw notice |
| `features/money/money-dashboard.tsx` | Passes both balances to the expense and cash-movement forms and to `UpcomingView`; Cash Log delete now **reads the response** and shows the refusal; source-linked rows show "Linked" with the reason instead of a delete button that cannot work |
| `features/money/upcoming-view.tsx` | The pay panel now opens for **every** frequency (one-time costs used to pay on the first click with nothing naming the account); method picker seeded from the cost's stored default; projected balance; overdraw confirmation; pay/delete failures surfaced |
| `features/money/recurring-form.tsx` | "Usually paid with", accounts named in the options, and a line saying the default never moves money on its own |
| `features/money/cash-movement-form.tsx` | Direction-aware projected balance for the chosen account; overdraw confirmation on a register "out"; `todayInBahrain()` instead of the UTC date |
| `features/purchases/purchase-actions.tsx` | Projected balance under each of the two "Paid from" buttons; cash overdraw needs confirmation |
| `features/cash-out/cash-out-list.tsx` | Owner-only register position while reviewing, and an explanation when the till is negative |

Pages wiring the balances in: `(owner)/owner/purchases/[id]/page.tsx`,
`(owner)/owner/cash-out/page.tsx`.

### Technical decisions

1. **The overdraw check warns, it does not block.** A till cannot really hold
   less than nothing, so a negative register nearly always means the method is
   wrong — but not always: the owner may know of cash the ledger has not
   recorded. Every overdraw is one explicit confirmation naming both figures,
   never a refusal. Blocking would stop the shop working.
2. **Only the register is flagged.** A bank account genuinely can be overdrawn;
   that is a real position, not a data-entry error.
3. **No balances on the worker cash-out form.** Workers must never see financial
   data (CLAUDE.md role rule), and that form has no method to choose — it is
   always register cash. The figures went on the **owner** review page instead.
4. **No overdraw gate on cash-out approval.** `logCashOut` debits the register
   when the *worker submits*, not on approval; approving changes no money and
   rejecting refunds it. A projected-balance warning on Approve would have been
   fiction. Recorded as a real gap below instead of papered over with UI.
5. **The recurring cost's `defaultMethod` stays a planning field.** It seeds the
   payment and is shown, rather than routing money invisibly. The payment and
   the plan are separate facts; paying one month in cash must not rewrite the
   plan, and the plan must not silently route the cash.
6. **An existing test was asserting the bug.** `money.test.ts`'s `today()`
   helper was `new Date().toISOString()`. It now uses `todayInBahrain`. It began
   failing the moment the service was fixed, because the run happened after
   21:00 UTC when Bahrain is already on the next day — the bug reproducing
   itself live.

### B0 (atomicity) — partly delivered, partly blocked

The transfer pair is two inserts. Real atomicity needs a Postgres function,
which needs a migration, which requirement 9 says must be exercised in an
isolated environment first — and **there is no Docker daemon in this container,
so `supabase start` cannot run**. Shipping untested SQL would break requirement 9
to satisfy requirement 1.

What was done instead, and it is weaker: both legs carry one shared transfer id,
so a half transfer is **findable and reversible** rather than invisible, and the
first leg is compensated if the second fails (proved by test). A crash between
the two statements still leaves one leg — but a tagged one.

**Blocked pending an isolated environment:** the `SECURITY INVOKER` Postgres
functions for every row of the B0 table. Carried forward to each phase that
needs one.

### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **229 tests pass** in 32 files (199 before, +30 new).
- New tests: `src/lib/calculations/payment-accounts.test.ts` (12) and
  `src/services/cash-integrity.test.ts` (18).
- **Both new guards were proved able to fail, not just to pass.** Reverting
  `removeCashMovement` to a bare delete fails 11 of the 18; removing the
  compensating delete fails the half-transfer test. Restored, all 18 pass.
- Covered explicitly: a register debit over the till needing confirmation; an
  unrecognised method routing to the bank and never the register; **two
  transfers of identical value and date staying distinct** (the 24.565 BHD
  payout lesson — identical values are legitimate); a deposit leaving total
  money unchanged.

### Outstanding gaps in this phase

- **No end-to-end run against a browser or production.** Needs app credentials
  this session does not hold and must not request. The forms are covered by the
  calculation and service tests; the rendering is not.
- **`logCashOut` debits the register with no check at all.** A worker can take
  the till negative at submission. The right fix is owner-side visibility (done)
  plus a per-row *as-of* balance on the review page, which needs the
  `getBalanceAsOf` helper that B2-6/B5-2 introduces. Deferred there deliberately,
  not forgotten.
- **`expenseCreateSchema.method` is still `z.string().min(1)`**, not an enum, and
  the new `recurringPaySchema.method` matches it for consistency. An unknown
  string routes to the bank, never the till, so this is safe — but tightening
  both to `PAYMENT_METHODS` is worth doing with B2-1.
- The page subtitle on `/owner/cash-out` is accurate; **CLAUDE.md's feature list
  describes cash-outs as deducting "on owner approval", which is wrong** — the
  movement is written at submission. Worth correcting in the docs.

---

## Phase 3 — Expense correctness · COMPLETE

### B2-1 — expense editing · COMPLETE (commit below)

**Problem.** No edit path existed: only `removeExpense` and
`DELETE /api/money/expenses/[id]`. Correcting a wrong payment method meant
deleting the expense and recording it again, losing its identity and history —
**0 of the 40 expenses ever recorded had been modified**, and the 2026-09-26
electricity bill could not be put right at all.

**Migration** — `supabase/migrations/20260727_expense_edit.sql`, **written and
tested locally, NOT applied to production**:

- `expense_edits` — audit table, owner-only RLS, full before/after JSONB
  snapshots of the expense, its lines and its movements.
- `expenses.method` loses its database-level `'Cash'` **default**. The form's
  default is what mis-routed September's bill; the same trap sat one layer down,
  where any future insert that omitted the column would repeat it silently. Every
  caller supplies it, so this breaks nothing and turns a silent wrong answer into
  a loud one.
- `update_expense_with_movement(...)` — one `SECURITY INVOKER` plpgsql function
  doing all four writes: the expense row, its lines, the old cash movement, the
  new one.

**Application** — `src/repositories/expenses.ts`
(`updateExpenseWithMovement` via `db.rpc`, plus `getExpense`),
`src/services/money.ts` (`updateExpense`, `expenseMovementReason` now shared with
`recordExpense` so create and edit cannot drift),
`src/lib/validators/money.ts` (`expenseUpdateSchema`),
`src/app/api/money/expenses/[id]/route.ts` (`PATCH`),
`src/features/money/expense-form.tsx` (edit mode),
`src/features/money/money-dashboard.tsx` (edit button; delete failures surfaced).

### Technical decisions

1. **B0 atomicity delivered properly here, not deferred.** The operation is a
   Postgres function called through one `db.rpc`, so the four writes cannot
   half-apply. **Measured, not assumed:** the identical mid-operation failure run
   as separate statements — which is what chained PostgREST calls do — leaves a
   50.000 BHD expense with **zero lines** and its money moved to the wrong
   account. Inside the function the same failure changes nothing.
2. **Deviation from the plan, stated plainly.** B2-1 said "reversal + replacement
   entries" for the cash movement. The movement is **replaced**, and the history
   goes to `expense_edits` instead. A reversing pair puts three rows in the Cash
   Log for every correction, and the owner reads that log daily; worse, a reversal
   dated today would leave every historical daily balance wrong, while a reversal
   dated to the original would be indistinguishable from the replacement anyway.
   Full before/after snapshots preserve more than an offsetting pair would, and
   keep the ledger readable. The no-in-place-rewrite requirement still holds.
3. **Editing adjusts the projected balance for the expense's own movement.** The
   shown balances already include it, so projecting the new total against them
   unchanged would count the expense twice. The old amount is added back first,
   against the account it currently sits on — which may not be the account it is
   moving to.
4. **The test stub's `rpc` is a recorder, not an implementation.**
   Re-implementing the function in TypeScript would mean tests passing against a
   second copy of logic production never runs. So unit tests assert what the
   service **decided** (account, total, reason, line shape) and the SQL tests
   assert what the database **did**.
5. **Lines are replaced wholesale.** The owner corrects a whole receipt; matching
   old lines to new ones would be guesswork.
6. **`npm run db:types` deliberately not run.** It reads the *linked production*
   project, where this migration is not applied, so it would emit types missing
   the new table. Run it immediately after the migration is approved and applied.

### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **237 tests pass** in 33 files (229 before, +8 new).
- `scripts/dev-db.sh test` — all 38 migrations replay from scratch, then
  `supabase/tests/expense_edit.sql` passes seven cases: a Cash→Bank correction
  moving both the expense and its movement; the expense keeping its id with the
  edit on record; lines replaced and the movement following the new total; a zero
  total posting no movement; **four rejected edits leaving zero partial state**;
  a missing expense reported rather than silently created; and **a worker unable
  to edit an expense**, because the function is SECURITY INVOKER and RLS still
  applies.

### Outstanding gaps

- **The migration is not applied to production** and must not be without
  separate approval. Until then the PATCH route will fail against production:
  the function does not exist there. The UI edit button is live in code but
  depends on it.
- No browser-level check of the edit form; no app credentials here.
- `expense_edits` has no UI yet. The data is captured; an owner-facing history
  panel is worth a small follow-up.

---

### B2-5 — recognition, due and payment dates · COMPLETE

**Problem.** `spent_on` was doing three jobs and getting two of them wrong. The
P&L keys on it, so it is really the recognition date — but `markRecurringPaid`
dated the cash movement "today" while dating the expense to its period, so the
two disagreed by construction: **865,000 fils of bank outflow on 2026-11-09
covering periods from 2026-08-16 to 2026-11-01**, and 830,000 fils on 2026-12-04
covering 2026-11-02 to 2026-12-02. Nothing recorded when a bill *fell due* at
all, so payables could not be aged.

**Migration** — `supabase/migrations/20260728_expense_three_dates.sql`, tested
locally, **not applied to production**:

- `spent_on` **renamed** to `recognised_on`; `due_on` and `paid_on` added.
- `paid_on` backfilled **from each expense's own cash movement**, not from its
  recognition date — for the arrears above those differ by up to twelve weeks,
  and the movement is the record of when money really moved. Where no movement
  exists (a zero-value expense) the recognition date stands in.
- `due_on` left NULL everywhere. It was never recorded, and inventing one would
  be fabrication.
- `update_expense_with_movement` re-created with the three dates. The old
  single-date signature is **dropped explicitly**, because `CREATE OR REPLACE`
  cannot change an argument list and leaving it would keep a second overload
  alive that still writes the old shape.
- A NULL `paid_on` posts **no** cash movement: the cost is recognised, no money
  has moved. Recording the payment later posts it on that date.

**Application** — `src/types/money.ts`, `src/lib/validators/money.ts`,
`src/repositories/expenses.ts`, `src/services/money.ts` (`recordExpense`,
`updateExpense`, and `markRecurringPaid`, which now records period /
due / paid separately), `src/features/money/expense-form.tsx`,
`src/features/money/money-dashboard.tsx`.

### Technical decisions

1. **Renamed rather than added alongside.** Two columns both meaning "when" is
   the exact failure this remediation is about: one drifts, silently, and nobody
   finds out for months. The rename makes divergence impossible and the compiler
   found all seven call sites — which it did, immediately.
2. **The form still shows one date.** "Due or paid on another date?" reveals the
   other two, and a "Not paid yet" checkbox withdraws the cash effect. A receipt
   paid on the spot — nearly every expense here — is unchanged, per requirement 5.
3. **An omitted `paid_on` means unpaid, never "today".** Guessing a payment date
   would invent a cash movement that never happened.
4. **No overdraw warning on an unpaid expense**, and no projected balance: it
   debits nothing.
5. **The backfill is the part worth proving**, because it is the only part that
   touches live rows. `scripts/dev-db.sh upto <version>` replays migrations up to
   a point so the next one meets data that already exists — the situation every
   production migration actually faces. `scripts/dev-db.sh backfill` then seeds
   production-shaped rows, applies the migration and asserts.

### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **240 tests pass** in 33 files (+3 new).
- `scripts/dev-db.sh test` — ten SQL cases, including arrears stored as three
  separate dates, an unpaid expense moving no money, and paying it later posting
  on that date.
- `scripts/dev-db.sh backfill` — six cases on production-shaped rows: a
  same-day receipt, **arrears keeping Aug 16 as the period and taking Nov 9 from
  the movement**, a zero-value expense falling back to its recognition date,
  `due_on` left empty, the cash ledger byte-for-byte unchanged, and `spent_on`
  gone so nothing can still read it.
- **Proved able to fail:** replacing the backfill with the naive
  `paid_on = recognised_on` fails with
  *"paid_on came from the period (2026-08-16) instead of the movement
  (2026-11-09)"*.

### Outstanding gaps

- **Two migrations now await production approval**: `20260727_expense_edit.sql`
  and `20260728_expense_three_dates.sql`. Until applied, the PATCH route and the
  three-date form cannot work against production, and `npm run db:types` would
  emit stale types.
- `due_on` is captured but nothing ages it yet. Real A/P is B5-2 (Phase 9).
- Historical expenses keep `due_on` NULL, so ageing only works going forward.

### B2-4 — duplicate protection by reference, not by value · COMPLETE

#### Problem

The owner verified **both** 24.565 BHD card payouts of 2026-11-24 as genuinely
received. Any guard matching on amount + date + channel would have rejected a
real payment. But a double-tap on the tablet, or a retry after a timeout, really
did record an action twice — a cash-out debits the register at submission, so the
till fell twice for one withdrawal.

Those are two different questions, and conflating them is what makes
duplicate protection either useless or dangerous.

#### The two mechanisms

| | `idempotency_key` | `reference` |
|---|---|---|
| Answers | "is this the same *submission*?" | "is this the same *payment the bank sent*?" |
| Source | minted by the form, one per attempt | typed by the owner from the statement |
| Enforcement | **partial unique index**, database-side | **none — deliberately non-unique** |
| On a hit | returns the first record, no second movement | shows a warning; saving still works |

Nothing anywhere compares amounts, dates, channels or platforms.

#### Changes

- **New** `supabase/migrations/20260729_idempotency_and_references.sql` —
  `reference` + `idempotency_key` on `settlement_payments` and `expenses`,
  `idempotency_key` on `register_cash_outs`, each with a **partial** unique index
  (`WHERE … IS NOT NULL`), plus a deliberately non-unique
  `settlement_payments_reference_idx (channel, reference)` for the lookup.
  Purchase payments need no key: `payPurchase` already refuses a paid purchase.
- **New** `src/repositories/idempotent.ts` — `insertIdempotent()` and
  `isUniqueViolation()`. Inserts **first** and recovers from SQLSTATE 23505,
  rather than checking then inserting, so the unique index closes the
  concurrency window instead of a read-modify-write race opening one. Returns
  `{ record, replayed }`.
- **New** `src/lib/idempotency.ts` — `newIdempotencyKey()`, `crypto.randomUUID`
  with a non-secure-context fallback so plain HTTP on the shop LAN still works.
- `src/services/money.ts` — `recordPayout`, `recordCommission` and
  `recordExpense` destructure `{ record, replayed }` and **return early on
  replay**, so a replayed submission posts no second cash movement.
  `src/services/register-cash-out.ts` likewise.
- Repositories `expenses.ts`, `settlement-payments.ts`, `register-cash-outs.ts`
  insert through `insertIdempotent`.
- Validators `money.ts`, `register-cash-out.ts` — shared
  `idempotencyKey` (16–64 chars, optional) and `paymentReference`.
- Forms — `expense-form.tsx`, `worker/cash-out-form.tsx` and
  `settlement-ledger.tsx` mint one key per attempt and take a **fresh key after
  success**, so a genuinely second payment of the same amount on the same day
  records normally.
- `settlement-ledger.tsx` also gained an optional **Bank reference** input, an
  advisory "already recorded?" panel computed from `ledger.payments` (already
  loaded — no new endpoint), the reference shown in the history list, and
  `todayInBahrain()` in both forms, replacing `new Date().toISOString()` in
  `PayoutForm` and `CommissionForm` — the same UTC-date bug as elsewhere.
- `src/types/money.ts` / `settlement-payments.ts` — `reference` on
  `SettlementPayment` and its row mapper.
- `src/test-stubs/fake-supabase.ts` — `UNIQUE_NOT_NULL` so the stub refuses an
  insert the real database would refuse.

#### Technical decisions

1. **Insert-then-recover, not check-then-insert.** A pre-flight `select` leaves a
   window where two requests both see nothing and both insert. The partial unique
   index is the only thing that actually serialises them, so the code is written
   around the violation rather than trying to avoid it.
2. **A replay returns the original record, not an error.** Telling the owner
   "failed" after the action succeeded is how the same payment gets entered a
   third time.
3. **`reference` is never unique.** A payout and its matching commission entry can
   legitimately carry the same bank reference, and the owner may mistype one.
   Enforcing it would re-create exactly the problem this task exists to avoid.
   A SQL case asserts the non-uniqueness, so a later "tidy-up" cannot quietly add
   a unique index.
4. **The duplicate warning is client-side.** `ledger.payments` is already on the
   page, so the check needs no endpoint, and — more importantly — it appears
   **before** saving, which a server-side check cannot. The unused
   `findSettlementPaymentsByReference` repository helper was deleted rather than
   left as dead code.
5. **No reference field on commission entries.** A commission is the owner's own
   record of what the provider kept, not a payment the bank can reference.
6. **The key belongs to the attempt, not the form.** Kept until success, replaced
   after it.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings) ·
  **248 tests pass** in 34 files · `scripts/dev-db.sh test` 16 SQL cases pass.
- New: `src/services/idempotency.test.ts` (8 tests) and
  `supabase/tests/idempotency.sql` (6 cases).
- **Both halves asserted, because the second is the one that would have cost real
  money:** two 24.565 BHD payouts of the same day both record — with distinct
  keys *and* with no key at all — while a repeated key records once and leaves one
  bank credit. Same for expenses and cash-outs.
- **Proved load-bearing:** removing `if (replayed) return payment;` fails the
  replay test (a second movement posts). The stub previously accepted duplicate
  keys, which made every replay test pass by inserting two rows; `UNIQUE_NOT_NULL`
  fixed that, and the tests were re-run to confirm they now fail without the
  guard.
- A SQL case asserts the migration wrote **no** keys onto existing rows, so all
  historical data keeps NULL and stays valid under both indexes.

#### Outstanding gaps

- The reference warning only sees the ledger on screen (one channel, and for
  delivery one platform). A reference reused across platforms is not flagged.
  Judged correct: a bank reference belongs to one platform's payout.
- POS imports have their own idempotency (by report date) and were not changed.

---

## Follow-ups after Phase 3 — now that an isolated database exists

Three things the owner asked for once `scripts/dev-db.sh` existed. All three are
complete.

### 1. Real atomicity for the register→bank transfer (B0 / B2-3)

**Why it was weaker before.** Phase 2 had no isolated database to test a
migration against, so a deposit stayed two PostgREST inserts with a shared
transfer id and a compensating delete. That delete only tidied up after an error
the process actually saw: a crash between the two statements still left money out
of the till and never in the bank.

**Now.** `supabase/migrations/20260730_atomic_cash_transfer.sql` adds
`transfer_register_to_bank(...)`, SECURITY INVOKER so the owner-only RLS policy
still decides who may post one. `transferToBank` is one `db.rpc` call and returns
the transfer id; `transferRegisterToBank` is the new repository function.

- The function **does not refuse an overdraw**. The form warns with both figures
  and the owner decides — a till can genuinely be short, and a ledger that
  refuses the entry just stops the books matching the cash.
- `supabase/tests/cash_transfer.sql`, 8 cases. The one that matters: a trigger
  raises on the bank leg, and **neither** leg survives. Beside it, the same
  failure driven through two separate statements — the old path — is shown
  leaving an orphan leg, so the atomicity cannot be mistaken for something
  Postgres does anyway.
- The five TypeScript tests that drove the two-insert path were rewritten to
  assert what the service **decides** (one rpc call, amount in fils, the date,
  the actor), since re-implementing a transaction in the stub would test a copy
  of logic production never runs. `makeFakeDb` gained `returnRpc` so a returned
  id can be followed through the service — still a recorder, not an
  implementation.
- A test now asserts the transfer posts **nothing** through the table API, so a
  leg cannot quietly go back on the path where it can commit alone.

### 2. The expense audit trail — verified, and two holes closed

Asked: that editing an expense preserves a **complete, immutable and
recoverable** record of previous amounts, dates, payment methods and ledger
movements. Checking each word found the first true and the other two not.

| Claim | Before | Now |
|---|---|---|
| Complete | **True.** `to_jsonb(e)` + all lines + all movements | unchanged, and now asserted against the catalogue |
| Immutable | **False.** `FOR ALL USING (is_owner)` let the owner rewrite or delete audit rows | append-only: policies for SELECT/INSERT only, `REVOKE UPDATE, DELETE`, and a trigger that refuses both |
| Recoverable | **False after a delete.** `ON DELETE CASCADE` destroyed an expense's whole history with it, and `removeExpense` recorded nothing | the FK is gone, so the trail outlives the expense, and a delete writes a final snapshot |

`supabase/migrations/20260731_expense_audit_integrity.sql` also replaces
`removeExpense`'s two PostgREST deletes with `delete_expense_with_audit(...)`:
one transaction, snapshot written first. The old pair could leave the movement
deleted and the expense in place — claiming money had moved from an account
nothing had debited.

- Two independent locks on immutability, because they fail differently. The
  policies cover anyone arriving as a logged-in user; the trigger covers the
  service role (which bypasses RLS), a migration, and the Supabase SQL editor.
  Without the trigger, "immutable" would mean "immutable unless you hold the
  easy key".
- `kind` ('edit' | 'delete') with a CHECK tying it to the shape of `after_json`,
  so "no snapshot taken" stays distinguishable from "the expense ended".

**Verification** — `supabase/tests/expense_audit.sql`, 5 cases:

- **Complete** is asserted from `information_schema`, not from a list: every
  column of `expenses` and of `cash_movements` must appear in the snapshot, so a
  column added later is covered without the test being touched and the trail
  cannot quietly stop being complete.
- **Immutable** is attempted as the database superuser, which bypasses RLS. It
  fails, as it must.
- **Recoverable** is proved by rebuilding the expense, its lines and its movement
  from the earliest snapshot alone and comparing field by field against it —
  not by asserting that some JSON was stored.
- **Proved able to fail:** dropping the trigger makes case 2 report *"an audit row
  was rewritten"*. Restoring the cascading FK makes case 3 fail too — and
  revealingly, it fails because the cascade's own DELETE is refused by the
  trigger, so the two locks reinforce each other: re-adding the FK breaks the
  delete rather than silently wiping history.

### 3. Database types from the isolated cluster, not production

`npm run db:types` was `supabase gen types --linked`, which reads **production**.
Production has only the migrations already approved, so it would have emitted
types missing every column this branch adds — and the compiler would then have
reported the new code as the thing that was wrong. It also needs Docker, which
is absent.

- `npm run db:types` is now `scripts/dev-db.sh types`: replay every migration on
  the isolated cluster, read the catalogue, write `src/types/database.ts`.
  The production path is kept as `npm run db:types:linked`, for once the
  migrations are applied.
- `supabase/gen-types.sql` describes the schema as one JSON document;
  `scripts/gen-types.mjs` renders it in the shape the Supabase CLI emits
  (`Row` / `Insert` / `Update` per table, `Views`, `Enums`, `Functions`, plus
  `Tables<"…">` helpers). Written by hand because `supabase gen types` runs
  pg_meta in a container.
- An `Insert` field is optional only where the database can fill it in (a default
  or an accepted null), so a forgotten NOT NULL column is a compile error. Note
  `expenses.method` is now **required** — the migration dropped its 'Cash'
  default, which is what mis-routed the September bill.
- Extension functions (pgcrypto's `pgp_*`, `gen_random_*`) are filtered out; they
  are not this app's API. An unmapped SQL type prints a warning rather than
  passing quietly as `unknown`.
- Current output: **29 tables, 4 views, 3 enums, 5 functions**. Committed, so the
  schema this branch expects is reviewable without running anything.

### Still outstanding before production

**Full Supabase integration testing.** The isolated cluster gives real DDL,
constraints, triggers, RLS and transactions, but it is not Supabase: no
PostgREST (so the 1,000-row cap is not reproduced and the `db.rpc` wire format is
not exercised), no Auth/JWT (RLS is driven by setting `request.jwt.claim.sub`),
no Storage/Realtime/Edge Functions, and Postgres 16 against production's 17.6.
Before deployment the five migrations in this branch and every multi-step money
operation need a run against a real Supabase stack — `supabase start` where
Docker exists, or a staging project. This is a requirement, not a nicety: an
atomicity proof against a bare server does not prove the same function behaves
through PostgREST under Supabase's roles.

---

## Phase 4 — Cash counting (B2-6) · COMPLETE

### Done: the expected figure, and a count that may be absent

**Problem 1 — the expected drawer figure was blind to most of the ledger.**
`computeExpectedCashFils` read two source tables (register cash-outs and cash
purchases) and nothing else, so five kinds of outflow left the till without
moving the expectation: a cash expense, a deposit to the bank, a manual cash-log
entry, a balance adjustment, and any money-in that was not a sale. On 2026-09-26
the 99.500 BHD electricity bill came out of the register and the expected figure
did not budge — so the whole shortfall presented as the worker's count being
wrong.

**Now** `src/lib/calculations/drawer.ts` works from the register's own ledger for
the day, so every movement counts by construction, including kinds added later.
Two details that matter:

- **Cash gone but not yet posted is added back out.** A cash purchase awaiting
  approval has left the drawer and is not in the ledger; so had the 2026-09-12
  cash-out whose movement was never written. Those are matched **by source id,
  never by amount**, so two genuine cash purchases of the same value on one day
  are not mistaken for one posted and one pending.
- **A closing's own posted cash sales are excluded** (`ignoreClosingId`), so the
  figure is identical before approval, at approval and after an edit. Without
  it, every approved day would read as double its sales.

`getExpectedDrawer` returns the workings — opening, sales, other in, ledger out,
unposted out — and the owner's review page now shows them as separate lines
instead of one opaque "cash out today".

**Problem 2 — "not counted" and "counted, empty" were the same value.**
`cash_counted_fils` was NOT NULL DEFAULT 0. 33 of 125 days recorded 0; on 31 of
them there were no cash sales at all, and those 31 produced **+1,246.133 BHD** of
"variance" that was never a shortage or an overage — it was the absence of a
measurement being subtracted from an expectation.

**Now** (`supabase/migrations/20260801_optional_cash_count.sql`):

- `cash_counted_fils` and `cash_variance_fils` are both nullable, with a CHECK
  tying them together: a variance cannot exist without a count, and a count
  cannot exist without a variance.
- **No existing row was reinterpreted.** The 33 zero-count days keep their zeros
  until the owner decides day by day which were counted — that is A2, and it
  needs the owner, not a migration. A SQL case asserts the migration nulled
  nothing.
- The wizard asks **"Did you count the drawer?"** with two explicit buttons and
  no default, and submit is blocked until it is answered. An untouched
  denomination list adds to 0, which is how the form's silence became a recorded
  measurement.
- `cashCountedBhd` is `nullable().optional()` with **no `.default(0)`** — a
  default there would put the confusion straight back.
- Profit's `cashVarianceFils` now sums only the days that were counted, and
  reports `countedClosingsCount` beside `closingsCount`. It stays display-only:
  whether a shortage is a loss is the owner's call through a reconciliation, not
  an arithmetic side effect.

**Also removed: the expected figure from the worker's screen.** The count step
showed "Register (system)" right beside the drawer count, so the count could be
made to match the answer — and B2-6 says the variance is for owner review only.
The card and the `registerCashFils` prop are gone, and the closing page no longer
loads the balance. The worker home screen still shows the till balance; that is a
separate decision and is left as it is.

**Verification**

- 274 unit tests (36 files), typecheck clean, 0 lint errors, 29 SQL cases.
- New: `src/lib/calculations/drawer.test.ts` (16), `src/services/closing-cash-count.test.ts`
  (8), `supabase/tests/optional_cash_count.sql` (6).
- **Proved able to fail:** restoring the old formula (source tables only, no
  ledger) fails **12** of the new tests, including one per invisible outflow kind.
- A test asserts the expected figure can be **negative** — the register genuinely
  was for ten weeks, and clamping would hide it.

### Done: approving a day is one transaction (B0 — EOD approval)

Approving a closing wrote the reconciliation, the status, the register cash-in
and a settlement per channel and platform — up to **eight separate writes**. A
failure part-way left a day approved with its cash in the register and part of
what it is owed never recorded: money booked as received against nothing owed,
the same shape as the 556-of-557 pending settlements, reached another way.

Editing an approved day was worse. It deleted the movement and the pending
settlements **first** and re-posted last, so an error in between lost the day's
money effects entirely while the day still read as approved.

`supabase/migrations/20260802_atomic_closing_approval.sql`:

- `approve_daily_closing(...)` — takes the row lock, **then** checks the status,
  so two approvals of one day cannot both pass the check and both post the money.
- `update_daily_closing_with_effects(...)` — figures, delivery lines and money
  effects together, re-checking under the lock that none of the day's settlements
  has been reconciled.
- `post_closing_effects(...)` — shared internal body. Postgres grants EXECUTE on
  a new function to PUBLIC, so it is explicitly **revoked**: called directly it
  would skip both guards above. A SQL case asserts it is not callable and that
  the two entry points are.
- Both post-and-assert: if the number of settlements written is not the number
  asked for, the whole thing raises rather than leaving a day owing less than it
  does.

**Settlement amounts are still computed in TypeScript.** Commission comes from
each platform's rate and fixed fee per order — business logic that already lives
in `src/services/delivery.ts`. Writing it again in plpgsql would give one
question two answers. `buildClosingSettlements` builds the rows; they travel as
one JSONB argument, the same arrangement `update_expense_with_movement` uses for
its lines. The edit path now builds them from the **edited** figures instead of
writing the lines and reading them back.

Four repository functions were **deleted**, not left unused:
`updateDailyClosing`, `updateDailyClosingReconciliation`,
`deleteDeliveryClosingLines`, `deletePendingSettlementsByClosing`. Each was a way
to write part of a closing without the transaction; leaving them exported is an
invitation to bypass it.

**Verification**

- 286 unit tests (37 files), typecheck clean, 0 lint errors, **45 SQL cases**.
- New: `src/services/closing-approval.test.ts` (12), `supabase/tests/closing_approval.sql`
  (10).
- **The atomicity case:** a trigger raises on the third settlement, by which
  point the status is approved, the cash-in is posted and two settlements are
  written. Afterwards the day is still `needs_review`, no movement exists, no
  settlement exists, and the register is unchanged to the fil.
- Also asserted: a second approval is refused and duplicates nothing; a zero
  cash-sales day posts no movement; an uncounted drawer keeps its null variance
  through approval; a reconciled day refuses to be edited and the refused edit
  changes nothing; the cash-in is **not** flagged `affects_pl` (revenue is
  recognised by the closing, so flagging it would count the takings twice); a
  worker cannot approve.
- A service test asserts the whole approval is **one** rpc call, so a future
  change that splits it apart fails here.

### Done: a balance check is measured against the day it was taken

The last item of B2-6. Physical counting is a **separate optional
reconciliation**, not part of closing: approving a day never posts a drawer
difference. Two defects in the same small operation:

1. **Wrong expectation.** The expected figure was the account's **all-time**
   balance whatever date the owner said the count was taken on. Counting the
   register as it stood last Tuesday and entering it today compared Tuesday's
   cash with today's books, so every movement in between read as a discrepancy —
   and was then posted as one. Both live checks are dated the day they were
   entered, so this had not bitten yet; it would the first time a past date was
   reconciled.
2. **Not atomic.** The check row and its cash movement were two writes. A
   failure between them leaves a recorded check that moved no money, or (on
   delete) a reversed movement with the check still claiming it.

**The expectation is now computed inside the function**, not passed in, so it is
read in the same transaction that writes it: a movement posted between the app's
read and the insert can no longer leave a stored expectation that was never
true. It is a sum of the ledger, not a business rule, so it belongs in SQL —
unlike settlement commission, which stays in the service.

#### Changes

| File | Change |
|---|---|
| `supabase/migrations/20260803_dated_balance_check.sql` | **new** — `record_balance_check(account, occurred_on, actual_fils, affects_pl, note, actor)` and `delete_balance_check(id)`, both SECURITY INVOKER; corrects the stale `expected_fils` column comment |
| `src/repositories/cash-movements.ts` | `getBalanceAsOf(db, account, date)` — net balance through a date **inclusive** |
| `src/repositories/balance-adjustments.ts` | `recordBalanceCheck` / `deleteBalanceCheck`; `insertBalanceAdjustment`, `InsertBalanceAdjustmentInput` and `deleteBalanceAdjustment` **removed** so the two-write path cannot come back |
| `src/services/money.ts` | `recordBalanceAdjustment` calls the rpc then reads the row back; `removeBalanceAdjustment` one call; `getAccountBalance(db, account, asOf?)` |
| `src/app/api/money/balances/route.ts` | **new** — owner-only `GET ?date=` returning both accounts as of that date |
| `src/features/money/balance-adjust.tsx` | shows the books **as of the chosen date**, and will not submit while that figure is unknown; `initial` prefill |
| `src/app/(owner)/owner/money/adjust/page.tsx` | accepts `?account=&date=&amount=&note=`, each validated before it reaches the form |
| `src/features/closing/closing-list.tsx` | "Reconcile the register to this count →" under a non-zero drawer difference |

#### Technical decisions

1. **The form will not submit while the dated expectation is unknown.** Showing
   today's figure as a fallback is how the owner would confirm one number and
   have the ledger record a difference against another.
2. **The read-back is the stored row.** `recordBalanceAdjustment` returns what
   the database wrote, not figures computed alongside it — only the database
   knows which expectation was actually used.
3. **The drawer difference and a register check are deliberately not the same
   number.** The drawer figure includes cash that has left the till but is not in
   the log yet; a balance check measures against the log alone. The link carries
   the counted amount and the date, and the reconcile page shows its own figure
   before anything is saved. Saying so in the UI beats quietly reconciling two
   different questions.
4. **The effect is asserted in SQL, the decision in TypeScript.** The four old
   unit tests drove the two-write path and were rewritten — the stub's `rpc` is a
   recorder, so a TypeScript reimplementation would test a copy of logic
   production never runs. They now assert the service asks for one atomic check
   in fils and **passes no expectation of its own** (`expect(args).not.toHaveProperty("p_expected_fils")`).

#### Verification

- **The dated expectation genuinely fails against the old behaviour.** Reverting
  the function to the all-time sum: `expected_fils is 33000 — the check was
  measured against the wrong date` (should be 35000).
- `supabase/tests/balance_check.sql` — **13 cases**: the dated expectation (with
  the all-time figure computed alongside, so the two cannot silently coincide);
  the counted day included and the day before excluded; a zero difference
  recorded but moving nothing; a shortage posting exactly one tagged outflow
  dated `occurred_on`, not today; **an adjusted account re-counting to zero
  difference** — the proof the adjustment actually corrects the books; an overage
  posting an inflow; the two accounts isolated; a negative count and an unknown
  account refused; delete removing both; a failure part-way leaving **neither**;
  a reversal that cannot complete changing **nothing**; a worker refused by RLS.
- `src/services/balance-adjustment.test.ts` — 11 tests (was 4).
- Full suite: typecheck clean, lint 0 errors (3 pre-existing warnings),
  **293 tests in 37 files**, **58 SQL cases in 7 files**.

---

## Phase 6 — Costing foundations (B3-4, B3-3) · COMPLETE

### Done: B3-4's three defects that corrupted data on every run

#### 1. A reversal invented inventory (the `Math.max(0, …)` clamp)

`cancelPurchase` and `updatePurchase` both un-landed stock with
`Math.max(0, qty - received)` and `Math.max(0, value - receivedValue)`. The
clamp only shows itself once the goods have moved on, which is the normal case
by the time anyone notices a purchase was wrong:

> Receive 100 units for 5.000 BHD, sell all 100 (stock 0, value 0), void the
> purchase. The clamp leaves 0 units worth 0 instead of −100 worth −5.000, so
> 5.000 BHD of recorded cost silently disappears and the item's average is wrong
> from then on.

It also broke the invariant `value = avg x qty` that `consumeStockAllowNegative`
maintains deliberately into negative territory, so a later receipt carried the
error forward instead of self-correcting. Negative stock is already a supported,
visible state — POS deductions and waste produce it and it raises an alert — so a
reversal had no reason to be the one operation that hides it.

New `reverseReceipt` in `src/lib/calculations/costing.ts`: the exact inverse of
`receiveStock`, no clamp, used by both sites through one `unlandStock` helper.
The helper deliberately leaves `last_unit_cost_fils` alone — the average before
the receipt is not recoverable from the current state, and a fallback derived
from a reversed position would cost future shortfalls at a number that was never
real.

#### 2. The lost payable, in create as well as edit

`updatePurchase` gated the cash movement on the purchase's STATUS:
`status === "approved" || (status === "needs_review" && method === "cash")`. A
purchase awaiting review, marked paid by **bank**, therefore set `is_paid = true`
and posted nothing — and the reversal above had already deleted whatever movement
it did have. Permanent: the purchase says it is paid, the bank is never debited,
and `getPayables` (which lists `!isPaid`) drops it for good.

`recordPurchase` had the same hole (`paying = status === "approved" && …`), so a
purchase *created* as needs-review-and-paid was a lost payable from birth.
Paying on delivery before the costs are reviewed is ordinary; there was never a
reason to exclude it.

One invariant now, in one function (`assertPayable`), used by both: **paid means
a movement exists.** Plus the same hole by another route — a `needs_review`
purchase can legitimately still total zero (the worker records the delivery, the
owner enters costs at approval), and marking THAT paid would again set `is_paid`
with no movement to post, so it is refused.

#### 3. A rejected edit left the purchase half-reversed

Found by the test for defect 2, not by reading. `updatePurchase` reversed stock
and deleted the payment movement in step 1, then validated in step 4 — so an
edit refused for an unknown item, a missing method or a zero total left the
stock already un-landed and the movement already gone. The owner saw an error
and the books quietly lost a receipt. Reads and checks now come first, writes
after.

This removes the reachable partial state from a *rejected* edit. A failure
**during** the writes still needs the transaction: `updatePurchase` is on the B0
list and gets its plpgsql function alongside B3-3's `inventory_cost_history`,
which the same function must write.

#### 4. The UTC date, again

`const today = () => new Date().toISOString().split("T")[0]` in
`src/services/purchases.ts` dated `received_on`. Between midnight and 03:00
Bahrain time that is yesterday — the bug `src/lib/dates.ts` exists to fix and
B2-5 found in the expense forms. Now `todayInBahrain()`.

#### 5. Payment date separated from delivery date

`paidOn` added to `purchaseCreateSchema` and to the edit form ("Money left the
account on"). Marking a purchase paid used to date the cash movement to
`purchasedOn`, so paying August's delivery in November recorded an August
payment — the conflation B2-5 removed from expenses, where it had put 865.000 BHD
of November cash into August and September periods.

### Done: zero-cost receipts are refused unless the goods were free

Three purchases sat pending at zero cost (11,400 ml fresh milk, 5,000 ml cream,
4,000 ml ice cream, all at 0). Approving them would have added 20,400 units at no
value and dragged the weighted average of the second-largest COGS item towards
zero, mis-costing every later sale.

**But free stock is real** — a supplier replacing spoiled milk, a roaster's
samples. Refusing every zero would push that into a fake 0.001, or into not
recording the stock at all. So a zero is allowed only when it is **stated
outright**, which also means that after this guard a zero on an approved line is
one the owner confirmed — what B3-3's cost history needs to know.

Guarded at every valuation moment, and nowhere else:

| Path | Treatment |
|---|---|
| Owner purchase (`purchaseItemSchema`) | zero refused without `freeOfCharge` |
| Owner approval (`purchaseApproveItemSchema`) | same — where stock actually gets its value |
| Owner receive (`receivePurchaseByOwner`) | in the SERVICE: the cost field is optional there (omitted keeps the order's draft), so only the service sees the resolved figure |
| Worker submission | **untouched** — the worker does not know costs; the owner enters them at approval |
| Placing an order | **untouched** — an expected price may genuinely be unknown, and an order touches no stock and no cash |

`freeOfCharge` is optional and not stored: it exists to make a zero deliberate at
the moment it is entered.

### Done: a field-level validation message now reaches the owner

Found while wiring the guard. The API routes return `parsed.error.flatten()`,
which splits issues into `formErrors` (on the object) and `fieldErrors` (on a
named field) — and all **ten** forms read only `formErrors[0]`. Every
field-level message in the app was therefore dropped and replaced with a generic
"Failed to …", including the new one. `flatten()` keys `fieldErrors` by the first
path segment only, so an issue on `items[0].unitCostFils` arrives under `items`.

New `src/lib/validation-message.ts` (`firstValidationMessage`) reads both buckets
and also passes through a plain sentence from a service. All ten forms use it.

### Changes

| File | Change |
|---|---|
| `src/lib/calculations/costing.ts` | **new** `reverseReceipt` |
| `src/services/purchases.ts` | `unlandStock`, `assertPayable`, validation before writes, `todayInBahrain`, the receive-path zero guard |
| `src/lib/validators/inventory.ts` | `freeOfCharge` + `costedLine` refinement, `freeOfChargeMessage`, `paidOn` on `purchaseCreateSchema` |
| `src/lib/validation-message.ts` | **new** — `firstValidationMessage` |
| `src/features/purchases/purchase-form.tsx`, `purchase-edit-form.tsx`, `purchase-actions.tsx`, `src/features/reviews/purchase-review-detail.tsx` | the "free of charge" option; the edit form also gains the payment date |
| 10 forms under `src/features/` | error surfacing through `firstValidationMessage` |

### Verification

- **Each fix was reverted and proved load-bearing:**
  - the clamp back → 3 failures in `purchase-reversal.test.ts`
    ("expected 0 to be -24000");
  - the status gate back → 3 failures ("expected 0 to be -1000", and a worker
    cash purchase no longer debiting the till);
  - the validate-after-reverse order → caught live, by the test for defect 2
    reporting the purchase had lost its stock.
- `src/services/purchase-reversal.test.ts` (14), `src/lib/validators/zero-cost.test.ts`
  (8), `src/lib/validation-message.test.ts` (5), 6 new `reverseReceipt` cases in
  `costing.test.ts`.
- Typecheck clean, lint 0 errors (3 pre-existing warnings), **326 tests in 40
  files**, 58 SQL cases in 7 files.

### Done: B3-3 — a cost history that explains every average

#### The problem

There was no stored cost history. The weighted average was derived on read as
`stock_value_fils / stock_base_qty`, and every writer — `landStock`,
`consumeStock`, `reconcileCount` — overwrote both numbers **in place**, keeping
no record of what they were before. So "average before / average after" was not
reconstructible for any movement, and a count that revalues stock left no trace
at all.

That is why the audit found three items whose average sits **above their
highest-ever purchase price** — Vanila Powder 6.5375 against a 6.1000 ceiling,
LowFat Milk 0.4787 against 0.4125, cling film 385.667 against 366.667. No
sequence of purchases can produce those figures; a count revaluation can, and
nothing recorded that it happened. Four more items carry unit-conversion errors
(Fairy Dish Soap 400×, Arwa Water 36×, Condensed Milk 5×) that took hand
re-derivation from purchase lines to find.

#### `inventory_cost_history` (`20260804_inventory_cost_history.sql`)

One row per movement: `inventory_item_id`, `occurred_on`, `source_type`
(`purchase` / `purchase_reverse` / `count` / `waste` / `pos_import` /
`opening`), `source_id`, `qty_delta`, `value_delta`, and the position the
movement left behind — `qty_after`, `value_after`, `avg_after`. RLS: owner and
pos_manager only, no worker policy.

**It is a positional chain, and that forced three decisions.**

1. **`seq bigserial` is the only order the chain may be read in.** Not
   `created_at`: inside one transaction `now()` is the transaction's start time,
   so a reversal and its replacement — which must be written together — get the
   same timestamp and the order falls through to a random uuid. This was caught
   by a test returning `['purchase','purchase','purchase_reverse']`, not by
   review. Not `occurred_on` either: that is the business date, and a backdated
   movement records the position as it stood when it was **applied**, so sorting
   by business date would put its `qty_after` before movements it already
   includes. A backdated row therefore shows visibly out of date order, which is
   informative rather than wrong.
2. **There is deliberately no delete-by-source.** Removing a row in the middle
   would leave every later row's `qty_after` following from a movement that no
   longer exists. A reversal is **appended**, which is also what actually
   happened to the stock. (`inventory_usage` does delete by source, and that is
   correct there: it is a COGS ledger reports filter on, not a running
   position.)
3. **`avg_after` is computed from the position, in one place.** Null at zero
   quantity — there is no average of nothing, and a 0 would read as "this item
   is free" in the one column the owner uses to judge cost. A **negative**
   position gets a real quotient: value and quantity are both negative, so it is
   the rate the shortfall is carried at, which is what a later receipt settles
   against.

`adjustStock` now takes a **required** `movement` argument (`sourceType`,
`sourceId`, `occurredOn`, `qtyBefore`, `valueBeforeFils`, `unitCostFils?`,
`note?`) and writes the history row itself. Required, not optional: the
compiler now finds any future writer that would move stock without explaining
it. Nine call sites were threaded through with source attribution and business
dates — `purchases.ts` (land/unland, from 7 callers), `waste.ts` (×2),
`inventory-count.ts` (×3), `pos-import.ts` (×2, dated to the import's report
date).

#### The backfill, and what it refuses to guess

Three steps: approved purchase lines → aggregated `inventory_usage` consumption,
negated → **one `opening` row per item for whatever gap remains**. Then a
`row_number()` renumbering so opening rows sort before the movements they
precede, and a `setval` to keep the sequence ahead.

`qty_after` / `value_after` are left **NULL** on backfilled rows and the panel
labels them "pre-history". The count revaluations are genuinely unrecoverable,
so inventing a position would be worse than admitting there isn't one.

The assertions first passed **vacuously** against the empty dev cluster —
removing the renumbering step still passed. `scripts/dev-db.sh backfill` was
generalised to a `BACKFILLS` array, a production-shaped fixture written
(`supabase/tests/fixtures/pre_cost_history.sql`: an item that adds up, one with
219 fils no purchase can account for, seeded opening stock, a zero-value
receipt, and a voided purchase that must not be replayed), and only then did
reverting the renumbering fail: `ERROR: 1 opening row(s) sort after a movement`.

#### The breakdown panel

`getItemCostBreakdown` (`src/services/inventory-costing.ts`) reads the item,
lists its history, annotates it, enriches purchase rows with supplier name and
the quantity in purchase units, and reports whether the chain **reconciles**
with the item's own figures. `src/features/inventory/cost-breakdown.tsx` renders
it on the owner item page, full width, reusing the existing Card layout.

When it does not reconcile the panel **says so**, with both totals. That is
expected on an item whose history predates the ledger; a panel that silently
disagreed with the item it describes would be worse than one that admits it.

#### Suspicious-entry highlighting

`src/lib/calculations/cost-history.ts` — five rules, each tied to a confirmed
audit finding rather than invented: `unit_mismatch` (base quantity ≠ purchase
quantity × units per purchase — this is Fairy Dish Soap, where "400ml" from the
item's name became a piece count), `off_median` (outside `COST_SPREAD_MULTIPLE`
= 2× the item's median — Arwa Water, Condensed Milk), `avg_jump` (the average
moving more than `AVG_JUMP_PCT` = 25% on one receipt), `above_highest` (an
average above the highest-ever purchase price — Vanila Powder, LowFat Milk,
cling film), `zero_cost`.

Shown as "worth checking", with the sentence "These are prompts to look, not
errors. A supplier really does change price, and a bulk pack really is cheaper
per unit."

#### Done: B0 — editing a purchase is one transaction

`20260805_atomic_purchase_edit.sql`. This is the "Purchase correction" row of
the B0 table, and the reason the cost history had to exist first: the same
function must write the stock position and the row that explains it, or the
panel's running average goes out of step with the item the first time an edit
half-fails.

`updatePurchase` was up to **seventeen separate writes** for a three-line
purchase, in an order that cannot be reshuffled — the old effects have to come
off before the new ones go on. The non-atomic sequence was run with a failure
injected at the replacement insert, and measured leaving:

| | After the failed edit |
|---|---|
| Stock | **0 / 0** — 24 000 ml of milk on the shelf the books say is gone |
| Purchase lines | **none at all** |
| Header | `is_paid = true`, total 1000 |
| Payment movement | **none** |

So: permanently paid, never debited, gone from `getPayables` for good, and a
purchase describing no goods. Under `update_purchase_with_effects` every one of
those is unchanged (`supabase/tests/purchase_edit.sql` case 6).

**Two technical decisions.**

1. **The resulting stock position is not passed in.** Business logic stays in
   TypeScript, as with `update_daily_closing_with_effects` — the unit
   conversion, the line rounding, `assertPayable`. But a weighted-average
   receipt is a signed **delta** on quantity and value, so `apply_stock_delta`
   reads each item's position under its own `FOR UPDATE` lock and adds to it.
   An app-side read-compute-write would be overwritten wholesale by any POS
   import that landed in between.
2. **Whether stock moves is decided inside the function, from the locked
   status** — not from the status the service read. A purchase approved between
   that read and the call would otherwise have its edit applied with no stock
   effect at all.

`apply_stock_delta` is the SQL counterpart of `adjustStock` +
`insertCostHistory`, `REVOKE EXECUTE … FROM PUBLIC` so a worker cannot move
stock directly (RLS on `inventory_items` would not stop them — they are allowed
to update it on a receive). It does not appear in `database.ts`, because the
type generator reads what `authenticated` may call, so the compiler also now
refuses it.

`deletePurchaseItems` and `updatePurchaseHeader` were **deleted** from the
repository, not left exported: both existed only for the edit path, and leaving
them would leave a second, non-atomic way to do the same thing that the next
caller would reach for without noticing.

#### Changes

| Path | What |
|---|---|
| `supabase/migrations/20260804_inventory_cost_history.sql` | new — table, RLS, three-step backfill, renumbering, `setval` |
| `supabase/migrations/20260805_atomic_purchase_edit.sql` | new — `apply_stock_delta` (internal), `update_purchase_with_effects` |
| `src/lib/calculations/cost-history.ts` | new — `avgAfterFils`, `annotateCostHistory`, the five rules |
| `src/repositories/inventory-cost-history.ts` | new — `insertCostHistory`, `listCostHistory` (by `seq`) |
| `src/features/inventory/cost-breakdown.tsx` | new — the panel |
| `src/repositories/inventory-items.ts` | `adjustStock` requires `movement`, writes the history row |
| `src/repositories/purchases.ts` | `updatePurchaseWithEffects`; the two non-atomic helpers removed |
| `src/services/purchases.ts` | `updatePurchase` is one RPC call |
| `src/services/inventory-costing.ts` | `getItemCostBreakdown`, `CostBreakdown` |
| `src/types/inventory.ts` | `CostHistorySource`, `InventoryCostHistory` |
| `src/app/(owner)/owner/inventory/[id]/page.tsx` | renders the panel full width |
| `src/services/{waste,inventory-count,pos-import}.ts` | source attribution on 7 stock writes |
| `src/test-stubs/fake-supabase.ts` | `SERIAL_COLUMNS` for `seq` |
| `scripts/dev-db.sh` | `cmd_backfill` loops a `BACKFILLS` array |

#### Verification

- **`supabase/tests/purchase_edit.sql`** — 10 cases: the edit replaces stock,
  lines, header and payment; the history records a reversal and a replacement on
  one date and the chain reconciles; re-landing from a sold-out position records
  **only** the correction (the clamp would leave 0 / 0); unpaid removes the
  payment and keeps the due date; a purchase marked paid before review debits
  the bank and moves no stock; **a failure part-way leaves nothing changed**; a
  voided purchase, an empty line set and paid-with-no-method all refused; a
  worker can neither edit a purchase nor call `apply_stock_delta`.
- **`supabase/tests/cost_history.sql`** — 8 cases, including the one the stub
  cannot show: rows written together share `created_at`, and `seq` orders them
  anyway.
- **`supabase/tests/backfill/cost_history.sql`** — 9 cases against the
  production-shaped fixture.
- **Three unit-test files rewritten**, the same move as `balance-adjustment.test.ts`
  in Phase 4: the stub's `rpc` is a recorder, not an implementation, so the
  service tests assert what is **asked for** and the SQL files assert what
  **happens**. `purchase-edit.test.ts` (4 → 8) now also asserts the service
  makes **no write of its own** — if any did, part of the edit escaped the
  transaction.
- `cost-history.test.ts` (6), `cost-history` calculations (15),
  `purchase-reversal.test.ts` (14).
- Typecheck clean, lint 0 errors (3 pre-existing warnings), **351 tests in 42
  files**, SQL 9 files all passing, backfill 2 files / 15 cases.
- Types regenerated **from the isolated cluster** (`scripts/dev-db.sh types`):
  30 tables, 4 views, 3 enums, 10 functions.

#### What B3-3 does not do

The panel reads the ledger; it does not **correct** anything. Restating a wrong
average over a historical period is B3-2 (Phase 7), which is where the
`above_highest` items get fixed rather than merely flagged.

### Phase 6 summary

Both items closed: B3-4 (the three data-corrupting defects, zero-cost receipts,
field-level validation messages) and B3-3 (cost history, backfill, panel,
highlighting, and the B0 transaction for `updatePurchase`).

---

## Phase 7 — Cost restatement (B3-2) · COMPLETE

### Done: the restatement engine, and the main Profit Report reads it

#### The problem

`effectiveUnitCostFils` is evaluated when stock is consumed and frozen into
`inventory_usage.cogs_fils`. Changing an item's `costing_method` or
`default_cost_fils` therefore fixes only the FUTURE, so a wrong average
permanently mis-costs every past sale — and B3-1 confirmed seven items with
wrong averages, three of them above their own highest-ever purchase price.

#### Three additive columns, not a rewrite of `cogs_fils`

`20260806_cost_restatement.sql`:

| Column on `inventory_usage` | Meaning |
|---|---|
| `original_cogs_fils` | what it cost at the time. Written **once**, by the first restatement to touch the row, never overwritten |
| `restated_cogs_fils` | what it costs now, or NULL when nothing restates it |
| `restatement_id` | which restatement currently owns it |

Plus `cost_restatements` (item, from/to method, old/new rate, period, status,
forward-costing flag and the item's previous method, note, actor, timestamps)
and `restatement_rows` (the audit trail of what each pass changed, from what to
what). Two CHECK constraints keep the columns honest: the restated figure and
its owner must both be set or both be null, and a restated row must know what it
originally cost or a reversal would have nothing to return to.

Inventory valuation is untouched — `stock_value_fils` keeps the actual cost. A
restatement moves the P&L, never the balance sheet. Asserted.

#### One rule, three callers

`covering_restatement(item, date)` returns the applied restatement in force: the
**highest-`seq`** one whose period covers the date, or nothing. That single rule
is what makes requirement 3 work.

- **Overlap composes by priority.** The later restatement wins over shared days
  by virtue of being later, so "supersede the earlier one for the overlap" needs
  no mutation of the earlier record.
- **Out-of-order reversal needs no stale snapshot.** Reverse the middle of three
  and the rows it owned fall back to the next-highest one that still covers
  them, re-derived from the rule. Reverse all of them and they land on
  `original_cogs_fils` to the fil.
- `recompute_usage_restatement` and the trigger below both call it, so apply and
  reverse cannot drift into disagreeing about what a row costs.

#### The trigger, which three ordinary things needed

A **BEFORE** trigger on `inventory_usage` (not AFTER — it sets the columns on
`NEW` instead of issuing an UPDATE, so there is no recursion). Without it these
would all silently escape an applied restatement:

1. **A POS import whose report date falls inside a restated period, uploaded
   later.** Imports are routinely days behind. Proved: removing the trigger
   fails with "a late import restated to NULL".
2. **A count or waste EDIT**, which deletes its ledger rows and re-inserts
   them — the replacements would arrive un-restated.
3. **A partial loss reclassification**, which SPLITS a row in two. The new half
   would have no restatement at all while the parent's restated figure still
   covered the whole original quantity, so the period would be over-costed.

`loss-adjustments.ts` was also changed to apportion `original_cogs_fils` by
quantity on a split, and to sum it back on a merge — otherwise the pair would
stop summing to what the consumption actually cost, and the variance (which is
exactly that difference) would be wrong by the child's share.

`covering_restatement` is `SECURITY DEFINER` because the trigger fires for
whoever writes the row, and `cost_restatements` is owner-only: the POS manager
processes POS imports, and without it their imports would land un-restated. It
exposes nothing new — a unit cost for an item, which they may already see.

#### Requirement 2: the MAIN Profit Report, not a side report

Every read path now goes through `effectiveCogsFils(row)` =
`restated_cogs_fils ?? cogs_fils`:

| File | What reads it |
|---|---|
| `src/services/profit.ts` | COGS total, per product, per group, per item, unattributed, waste, count shrinkage |
| `src/services/losses.ts` | the Losses report and its per-item drill-down |
| `src/services/usage-report.ts` | Used vs Wasted — percentages **of value** |
| `src/services/inventory-insights.ts` | the fast-mover ranking by value consumed |

A `??`, deliberately, not a `||`: an item restated to free must report zero, not
fall back to its old cost. Unit-tested.

#### Requirement 7: the variance is a reconciliation line

```
effectiveCogs   = COALESCE(restated_cogs_fils, cogs_fils)   -- one source of truth
costingVariance = Σ(original_cogs_fils − effectiveCogs)     -- DISPLAY ONLY
```

`summary.costingVarianceFils` and `summary.netProfitOnOriginalBasisFils` are
reported so the owner can read both bases; neither enters the arithmetic. The
test is the identity:

```
netProfit(restated) − netProfit(original) === costingVariance
```

**Proved load-bearing:** reverting one single read path —
`sum(posUsage.map(effectiveCogsFils))` back to `sum(posUsage.map((u) => u.cogsFils))` —
fails three tests including that identity.

#### A vacuous-test bug found and fixed across every SQL file

While proving the trigger load-bearing, the test **passed with the trigger
removed**. The reason: in plpgsql `NULL <> 120` evaluates to NULL, and `IF NULL
THEN` is treated as FALSE — so every assertion of the form
`IF v_x <> expected THEN RAISE` silently passed whenever the value read was
NULL, which is exactly the failure those assertions exist to catch.

**106 comparisons across all 12 SQL test files** were changed to `IS DISTINCT
FROM`, including record fields, jsonb paths, scalar subqueries and array
elements. All files still pass with genuine assertions, and the trigger removal
now fails as it should.

#### Changes

| Path | What |
|---|---|
| `supabase/migrations/20260806_cost_restatement.sql` | new — tables, columns, constraints, RLS, `covering_restatement`, the trigger, `recompute_usage_restatement`, `apply_cost_restatement`, `reverse_cost_restatement` |
| `src/lib/calculations/cost-restatement.ts` | new — `restatedCogsFils`, `effectiveCogsFils`, `costingVarianceFils`, overlap and narrowing |
| `src/repositories/cost-restatements.ts` | new — lists, reads, the two RPC wrappers |
| `src/services/cost-restatement.ts` | new — `previewRestatement`, `applyRestatement`, `reverseRestatement` |
| `src/services/profit.ts` | the effective cost, plus the `costing` reconciliation block |
| `src/services/{losses,usage-report,inventory-insights}.ts` | the same effective cost |
| `src/services/loss-adjustments.ts` | apportions `original_cogs_fils` on a split, sums it on a merge |
| `src/repositories/inventory-usage.ts` | maps the three columns; `getEarliestUsageDate` |
| `src/types/{inventory,reports}.ts` | `CostRestatement`, `RestatementStatus`, `CostingBasisReport`, three fields on `InventoryUsage`, two on `ProfitSummary` |

#### Verification

- **`supabase/tests/cost_restatement.sql`** — 14 cases: a restatement re-costs
  its own period and nothing else; a count overage stays a credit and waste is
  restated with the rest; a late import is restated by the trigger; **three
  overlapping restatements with the middle one reversed changes nothing**; a
  full reversal lands on the original cost to the fil; the original survives any
  number of corrections; forward costing follows the restatement and its
  reversal; a sub-fil rate is not rounded away; an empty period and a second
  reversal are refused; **reversing releases every row in its period, not only
  the ones it looped over**; a failed restatement leaves nothing behind; stock
  quantity and value are exactly as they were; a worker can neither read nor
  apply one.
- **Both DB guards proved load-bearing**: removing the trigger fails case 3;
  scoping the reversal by `restatement_rows` instead of by period fails case 9b.
- `src/lib/calculations/cost-restatement.test.ts` (20),
  `src/services/cost-restatement.test.ts` (20), 6 new cases in `profit.test.ts`.
- Typecheck clean, lint 0 errors (3 pre-existing warnings), **397 tests in 44
  files**, SQL 10 files, backfill 2 files / 15 cases.
- Types regenerated from the isolated cluster: 32 tables, 4 views, 3 enums, 13
  functions.

### Done: the owner-facing UI

**`src/features/profit/restatement-panel.tsx`**, on the owner item page below
the cost breakdown — the breakdown is what shows the average is wrong, so the
fix belongs under it.

- **Preview is mandatory.** The Apply button does not exist until a preview has
  been run, and any change to the rate or dates clears it. Nothing is stored
  from a preview; it is recomputed from the ledger at the moment of applying.
- **Per month**: quantity, cost as recorded, cost restated, and what net profit
  does. Plus the split between COGS and losses, "the same figure split the way
  the Profit page reads it".
- **Per product**: recipe cost before and after, for the products that actually
  use the item. With the honest caveat that these only move if the owner also
  costs the item at the new rate going forward — recipe cost and margin read
  `item.costingMethod` and `item.defaultCostFils` live
  (`services/products.ts:52`), so the `setItemFixed` checkbox is what makes them
  follow, and no extra code was needed for the plan's "must also update recipe
  costs and product profitability".
- **The overlap decision is the owner's.** When the period collides with an
  applied restatement the panel names each collision and the exact days, and
  offers two buttons: let this one win over those days, or start on the day
  after the existing one. When the existing restatement covers the whole period
  it says so instead of offering an impossible narrowing.
- **The `above_highest` case is called out by name**: when the item's live cost
  exceeds the highest price ever paid for it, the panel says so in red, because
  that is the state no sequence of purchases can produce and the reason the
  panel exists. `getHighestPurchaseRateFils` reads it from the cost history.
- **History**, including reversed restatements, each with its period, old and
  new rate, and a Reverse action behind a confirmation that explains the
  fallback.

**`/api/restatements`** — POST previews (writes nothing), PUT applies, DELETE
reverses. Thin: validate with Zod, call the service, respond, with
`firstValidationMessage` so a field error reaches the owner.

**The Profit page** gained a **Costing basis** card, shown only when something
in the period was restated: COGS, losses and net profit side by side as
recorded / as restated / difference. It ends with the sentence that matters —
"The difference is already inside the figures above … It is not deducted a
second time."

*Deviation from the plan, deliberate:* the plan asked for an Actual / Fixed /
Variance **toggle**. A three-column comparison shows the same three figures
without a piece of client state, and is always truthful rather than depending on
which mode the page is in. The substance of the requirement — the corrected
basis is the default, and the original stays readable — is met.

### Verification of the UI

- Typecheck clean, lint 0 errors (3 pre-existing warnings), 397 tests in 44
  files, `next build` compiles every route.
- **Not verified**: no end-to-end render against a real database. The local
  cluster has no PostgREST and no Auth, and production is read-only — the same
  gap recorded in Phase 1, unchanged.

---

## Phase 8 — Delivery platform accounting (B4) · COMPLETE

Roadmap order: B4-4 → B4-3 → B4-2 → B4-1 (+B0 for reconciliation). Dates first,
because a rate correction and a reconciliation both have to say *which period*,
and until this commit half the rows had no date to say it with.

### B4-4 — every settlement row has a date a report can filter on

**The hole.** Three different dates matter to a platform payment and the schema
let all three be null:

| What | Column | State before |
|---|---|---|
| sales date | `settlements.sales_date` | null on every manually entered row |
| invoice period | `settlement_payments.period_from/to` | null on all 187 payouts |
| payment date | `settlement_payments.received_on` | null on commissions, and on early payouts |

A null cannot be compared to a range, so those rows dropped silently out of
every dated report: a fee that reduced no month's profit, a receivable that
belonged to no month's balance.

**Migration `20260807_settlement_dates.sql`** backfills a date onto every
existing row and then makes the invariant the validators already enforce a
database rule — every settlement has a sales date, every commission an ordered
invoice period, every payout a received-on date. Backfilled dates come from
`created_at`, which is the day the row was *recorded*, not the day the money
moved; that is recorded in the migration as the honest best available, because
the alternative is a row no report can see. Nothing guesses.

**`src/lib/calculations/fee-apportionment.ts`** — a fee belongs to the days it
covers. `apportionToPeriod` gives October 7/12 of a 25 Oct – 5 Nov statement and
November 5/12. Every share is a difference of two *running totals* rather than a
rounded slice, so consecutive periods telescope and a partition of the window
always sums to the whole fee exactly — requirement 7 from the other side: a fee
must not be counted twice, and must not evaporate at a period edge either. A
day-by-day test reconstructs a 12-day fee from twelve one-day periods to the
fil.

**The bug this fixes, measured.** The old read filtered recorded fees on
`period_to` alone. Reverting to it fails the new tests with `expected 24000 to
be 12000` — the straddling fee charged in full to October *and* to November.
A fee recorded with no dates was charged to neither.

**Balances and flows are now separate figures.** `getSettlementLedgers(db,
period?)` returns both:

- *position as at the period end* — accrued, received, kept, still owed. A
  receivable is carried forward from every sale ever made, so it does not shrink
  because a shorter period was picked. A test asserts September's debt is still
  owed in an October report.
- *activity inside the period* — accrued, received, commission (apportioned).

The page previously showed the lifetime position under column headings that read
like a month's. That is how 5,520.729 BHD of lifetime accrual read as money
currently owed.

**Two UTC-clock bugs fixed**, the same class the dates helper exists for:
`monthBounds()` on the Money overview and `payPurchase`'s default payment date
both used the server's UTC day, which is the shop's day for all but three hours
— and in those three hours on the 1st, every figure belonged to last month.

**The `Math.max(0, …)` clamp in the cash-flow projection is gone.** A channel
that has received more than it ever accrued means a duplicated payout or
accruals that are too low. Clamping it to zero made the projection look
reasonable and hid the discrepancy for good; it now shows as negative, with a
line on the ledger saying which of the two it probably is.

**The Delivery → Report tab was the main offender** and is fixed here rather
than deferred: it is now period-scoped, and its "Received" column reads the
ledger instead of `actual_fils` on the per-day settlement rows. 556 of 557 of
those are still pending — receipts are entered through the payout path — so the
column showed 0.000 beside a lifetime Pending figure, reading as a platform that
had never paid anything.

**A stub fidelity gap closed.** `makeFakeDb` now stamps `created_at`/
`updated_at` on seeded rows as an INSERT already did. Every table declares both
NOT NULL DEFAULT now(), so a seeded row without them was a row the database
could not hold — code that read one crashed in tests while working in
production, which is the wrong way round.

**Dead code removed:** `listSettlementPayments` (every row, no date filter).
Leaving an undated read exported would leave a second way to build the same
ledger, and the next caller to reach for it would get lifetime figures under a
period heading — the bug this commit fixes.

### Verification

- Typecheck clean, lint 0 errors (3 pre-existing warnings), **427 tests in 45
  files** (18 new apportionment, 8 new dated-ledger, 4 new profit), 11 SQL test
  files green, 3 backfill files green.
- `settlement_dates` backfill proved load-bearing twice: with the backfill
  removed the migration cannot even complete (`check constraint
  settlement_payments_dated is violated by some row`), and with a *naive*
  backfill that dates everything to the entry day it fails with `end-only
  commission got 2026-11-04 .. 2026-11-04 (expected 2026-10-31 both)` — the
  recorded date must win over the entry date.
- Types regenerated from the isolated cluster; `settlements.sales_date` is now
  non-null in `database.ts` and in the `Settlement` type, so the compiler
  carries the guarantee and the defensive `?? ""` fallbacks are gone.
- `next build` compiles every route.

### B4-3 — which rate applied, and when

Three faults, all about a commission figure that could not be traced to a rate.

**1. The rate was read live and never recorded.** A day's commission was worked
out once, at EOD approval, from whatever `delivery_platforms` said at that
moment. Beanz is configured at 12.5% while 421,929 fils of its gross accrued at
exactly 10.00% — the rate change was made, never reached the figures, and
nothing in the data showed it. Keeta and Beanz were also seeded at 0% and
active, so their first sales booked no commission at all.

**2. One column held two different facts.** `settlements.fee_fils` carried the
accrued commission, and `confirmSettlementReceived` then **overwrote** it with
the fee worked out at receipt. Because `expected_fils` is already net, that
overwrite is normally 0 — so confirming a payout silently erased a closed
month's commission expense and raised its profit, months later.

**3. A wrong historical rate could not be corrected.**

**Migration `20260808_delivery_rate_history.sql`:**

- `settlements.fee_fils` → **`accrued_fee_fils`**, plus a new
  `received_fee_fils`. Renamed rather than left alongside a new column — two
  columns both meaning "the fee" is the silent-divergence class this ends, and
  the rename made the compiler find all four readers. `confirmSettlementReceived`
  now writes only the receipt-side column, and `profit.ts` reads only the
  accrual, so confirming a payout can no longer move a closed month.
- **`delivery_platform_rates`** — effective-dated rates, with
  `platform_rate_on(platform, date)` returning the latest rate starting on or
  before the date. `rateOn` in `src/lib/calculations/delivery-rates.ts` is the
  same rule in TypeScript, and both return **nothing** for a date before every
  recorded rate rather than 0% — a caller treating "unknown" as zero is exactly
  how Keeta and Beanz booked no commission.
- **A rate snapshot on the accrual**: `commission_bps`, `fixed_fee_fils` and
  `commission_fils` on `daily_closing_delivery_lines`. The snapshot is written
  from the *same payload row* that carried the accrual, so a figure and its
  stated rate cannot disagree. Historical rows keep NULL for the rate — it is
  genuinely not known, and filling it from today's configured rate is the error
  that hid the discrepancy — but `commission_fils` is backfilled exactly from
  the matching settlement.
- **`recompute_platform_commission`** and `reverse_commission_recompute`, with
  `commission_recomputes` + `commission_recompute_rows` holding both sides of
  both figures per day. One transaction each. Pending settlements only: a
  reconciled day's money has arrived, and changing what was expected afterwards
  would put the ledger at odds with the bank. A day with **no rate on record
  stops the whole run** rather than being charged 0%.
- `post_closing_effects` and the closing-edit path redefined to follow the
  rename and write the snapshot, with the delivery-line write pulled into one
  shared `write_closing_delivery_lines` so neither of the two paths can forget
  the snapshot columns.

**The accrual now reads the rate in force on the day being closed**, not the
platform's current rate. Approving last week's EOD today used to charge today's
rate to last week's sales.

**Adding a rate changes nothing already accrued.** Past days keep what they were
charged until the owner runs the correction and sees what it would move —
silently shifting a closed month's profit because a rate row was added is the
opposite of what rate history is for. The panel says so in those words.

**UI**: a rate-history panel on Delivery → Settings — the dated rates with the
current one badged, "Add a rate change", and the correction below it. Preview is
mandatory and any date change clears it. The preview tabulates each day's gross,
orders, rate, charged, should-be and change, with the effect on net profit
carrying the right sign (more commission is less profit). Days with no rate and
days already reconciled are **named**, not silently skipped. History rows carry
a Reverse action.

### Verification of B4-3

- Typecheck clean, lint 0 errors (3 pre-existing warnings), **453 tests in 47
  files** (11 new rate-lookup, 15 new recompute-service, 3 fixture updates),
  **11 SQL files** green including the new `commission_recompute.sql` (12
  cases), 3 backfill files green, types regenerated from the isolated cluster
  (35 tables, 16 functions), `next build` compiles.
- **Two regressions proved load-bearing.** Reading the platform's live rate
  instead of the dated one fails with `October already agreed with its rate but
  moved to 12500/87500` — October charged November's rate, the exact fault.
  Dropping the pending-only filter fails with `a received settlement was
  re-accrued`.
- The SQL suite also proves: a missing rate aborts the run and leaves October
  untouched; a no-op recompute is refused rather than recorded; a reversal
  restores both figures to the fil; a reversed recompute cannot be reversed
  twice; the per-order fee is charged per order.

### B4-2 — the charges that were invisible to profit

#### The problem

The platform model could represent exactly one kind of deduction: a percentage
plus a fixed fee, per order. Everything else a platform actually charges — the
owner's 25 BHD/month Talabat subscription, marketing fees, merchant-funded
discounts, a card processor's cut — had nowhere to go, so it was entered as a
delivery "commission" entry.

That made it **invisible**. `profit.ts` excluded every commission entry on the
delivery channel from the P&L, and correctly so: the per-order commission is
already inside `expected_fils`, and counting the entry too would deduct the same
money twice. But the exclusion was by **channel**, and a subscription is not a
per-order commission. **236,392 fils** of recorded Talabat and Beanz charges
reduced no month's profit.

The channel was never the right question. The question is what the charge *is*.

#### `fee_kind`, and the rule that replaced the channel test

`settlement_payments.fee_kind` types every charge: `order_commission`,
`subscription`, `processing`, `marketing`, `promo_funded`, `other`. The P&L rule
is now one predicate, in `src/lib/calculations/settlement-fees.ts`:

```ts
export function feeReachesPl(channel: LedgerChannel, kind: FeeKind | null) {
  if (kind === null) return false;
  return !(channel === "delivery" && kind === "order_commission");
}
```

Only a *per-order delivery commission* is still excluded, because only that one
is already in the accrual. A delivery subscription reduces profit. A card
processing fee reduces profit, as it always did. Nothing else changed shape, so
no closed month moves except by the charges that should have been in it.

**The untyped row returns `false`.** A charge whose kind is unknown is not
guessed at — guessing is what booked Keeta and Beanz at 0% commission. New rows
cannot be untyped (`fee_kind` is required by the validator and by a CHECK), so
this only governs anything the backfill could not classify.

#### The backfill reads the owner's own wording, and refuses to invent

`fee_type` was free text. The backfill matches it case-insensitively onto the
preset labels and the words the owner actually typed, then:

- a **non-delivery** charge with no recognisable label becomes `processing` — a
  card or BenefitPay deduction is the processor's cut, and it already reduced
  profit, so this changes no figure;
- a **delivery** charge with no recognisable label becomes `order_commission` —
  the status quo. It stays out of the P&L, so **no closed month moves on a
  guess**. The owner can retype it, and then it counts.

The alternative — defaulting unlabelled delivery charges to `other` so they
count — would have silently re-opened months on an assumption. The backfill
leaves the ambiguous ones where they were and the UI makes them visible.

#### A CHECK constraint treats NULL as satisfied

The constraint was written

```sql
CASE kind WHEN 'commission' THEN fee_kind IN ('order_commission', …) ELSE … END
```

and accepted an untyped commission. `NULL IN (…)` is NULL, not false, and
Postgres accepts a row whose CHECK evaluates to NULL — so the single case the
constraint existed to catch was the one case it let through. It now reads
`fee_kind IS NOT NULL AND fee_kind IN (…)`.

This is the **third** appearance of the same trap in this remediation: `<>`
versus `IS DISTINCT FROM` in plpgsql assertions (106 comparisons), `IF NULL
THEN` being false, and now a NULL CHECK passing. Each was caught by a negative
test that asserted a write would be *refused*; none would have been caught by a
test that only asserted correct writes succeed. The backfill test found this one:
`ERROR: an untyped charge was accepted`.

#### `platform_invoices`, with a derived status

A light invoice entity — channel, platform, period, reference, total, note — so
a statement can be reconciled against the charges entered from it. Charges link
to it through `settlement_payments.invoice_id`.

**Deviation from the plan, deliberate.** The plan said "pending/partial/settled
status". It is **derived**, not stored: `invoiceStatus(totalFils, recordedFils)`
reads the linked lines. A stored status is a second copy of a sum, and this
codebase has already been bitten twice by two columns that mean the same thing
drifting apart (`fee_fils` serving both accrual and receipt; `spent_on` versus
the movement date). A derived status cannot say "settled" while the lines say
otherwise.

#### Changes

- **`supabase/migrations/20260809_platform_fee_kinds.sql`** — `fee_kind` with the
  wording-based backfill and the CHECK above; `platform_invoices` (RLS
  owner-only); `settlement_payments.invoice_id`.
- **`src/lib/calculations/settlement-fees.ts`** (new, replaces
  `src/lib/settlement-fees.ts`) — `feeReachesPl`, `invoiceStatus`, the kind
  vocabulary with labels, hints and per-channel subsets. 14 tests.
- **`src/services/profit.ts`** — fees filtered by `feeReachesPl`, apportioned by
  day through B4-4's `apportionToPeriod`, broken out per kind, with the excluded
  per-order commissions totalled separately as `reconcilingOnlyFils`.
- **`src/services/money.ts`** — `getPlatformInvoices`, `recordPlatformInvoice`,
  `removePlatformInvoice`.
- **`src/repositories/platform-invoices.ts`** (new);
  `src/repositories/settlement-payments.ts` maps the two new columns.
- **`src/lib/validators/money.ts`** — `feeKind` **required** on a commission
  entry, optional `invoiceId`; `platformInvoiceCreateSchema`.
- **`src/app/api/money/invoices/route.ts`** (new).
- **UI** — the commission form picks a kind, shows a hint, and states in words
  whether the charge **will** or **will NOT** reduce profit before it is saved;
  a free-text "Their wording" field keeps the statement's own language.
  `src/features/delivery/invoice-panel.tsx` (new) shows billed versus recorded
  versus unaccounted per invoice. The Profit page lists fees by kind with a
  reconciliation footer naming what is not counted again.
- **`src/types/reports.ts`**, **`src/types/money.ts`** — the new shapes.

#### Verification of B4-2

- Typecheck clean, lint 0 errors (3 pre-existing warnings), **473 tests in 48
  files** (14 new fee-rule tests, 6 new profit cases), **11 SQL files** green,
  **4 backfill files** green including the new `fee_kinds.sql`, types regenerated
  from the isolated cluster (36 tables), `next build` compiles.
- **The double-counting guard holds both ways.** "lowers net profit by the newly
  visible charges, once" asserts a subscription reduces profit by its own amount
  and no more; "still does not count a recorded per-order commission twice"
  asserts the accrual is not joined by the entry. Reverting `feeReachesPl` to the
  old channel test fails the first; making it return `true` for everything fails
  the second.
- The backfill test proves the preset labels and the owner's own wording are both
  read, that an ambiguous delivery charge is left where it was, that payouts stay
  untyped, and — three negative cases — that an untyped charge, a payout carrying
  a kind, and an unknown kind are all refused.

### B4-1 — a payout retires the days it paid for

#### The problem

560 of 561 accrued days said `pending`. 4.9 of the 5.56 million fils accrued had
already arrived.

The cause was two mechanisms for one event. Accruals were meant to be retired a
day at a time through `confirmSettlement`, or several at once through
`reconcileSettlements` — and **no screen has ever called either**. Both were
reachable only by hand-written HTTP. What the owner actually uses is the pooled
payment ledger: one `settlement_payments` row per bank credit, because platforms
pay in lump sums covering many days. Those rows never touched `settlements`.

So the channel totals were roughly right while every individual day was wrong,
and an outstanding receivable you cannot date is one you cannot chase. Jahez has
owed 10.385 BHD across nine days since **2026-07-13** — five months — and nothing
on any screen said which nine. `recompute_platform_commission`'s pending-only
guard also protected nothing, because every day qualified.

#### One mechanism, and the allocation ledger

`settlement_allocations` records which receipt retired which day and by how
much. A receipt allocates itself FIFO against the outstanding days, splitting
the last one it reaches. What is outstanding on a day is `expected_fils -
retired_fils`; the channel receivable is the sum of those, **not**
`pooled accrual − received − commission`.

`confirmSettlement` and `reconcileSettlements` are **deleted** with their
routes, schemas and `confirmSettlementReceived`. Proportional spreading went
with them: it invented a correspondence between a lump sum and the days inside
it, where oldest-first invents nothing and is how a receivable actually clears.

Two rules the function will not bend:

- **It never reaches past the receipt's own date.** You cannot be paid for sales
  that have not happened, and a payout running forward would quietly absorb
  money no accrued day was waiting for. When the owner names the days
  explicitly, their choice wins and the cap does not apply.
- **Money it cannot place is returned, not swallowed.** `allocate_settlement_payment`
  returns the unplaced remainder, `recordPayout` passes it up, and the form says
  so in words: a day never closed, a payout entered twice, or payment in
  advance. The old `Math.max(0, …)` that hid this is what B4-4 removed from the
  projection; this is the same principle at the point the money is recorded.

#### A finding: the delivery receivable was understated by 236,392 fils

Which charges retire a receivable is the same question B4-2 asked of the P&L,
and deliberately the same answer — `feeReachesPl`, implemented again in SQL as
`fee_is_additional_to_accrual` because the allocation function cannot call
TypeScript. Is the charge **additional** to what the accrual already nets off?

- A card or BenefitPay processing fee is. Those channels accrue GROSS, so the
  processor's cut is part of what settles the day.
- A delivery per-order commission is **not**. A delivery day accrues NET of it.

The pooled formula subtracted every commission entry, so a recorded delivery
per-order commission was written off the receivable **a second time**. Recomputed
from live data today:

| | Accrued pending | Payouts | Charges | Old still-owed | Corrected |
|---|---:|---:|---:|---:|---:|
| Card | 4,194,275 | 3,827,339 | 125,909 | 241,027 | 241,027 |
| BenefitPay | 284,488 | 36,900 | 41,757 | 205,831 | 205,831 |
| Talabat | 507,584 | 286,936 | 204,462 | 16,186 | **220,648** |
| Beanz | 383,148 | 344,773 | 31,930 | 6,445 | **38,375** |
| Keeta | 178,811 | 170,114 | 0 | 8,697 | 8,697 |
| Jahez | 10,385 | 0 | 0 | 10,385 | 10,385 |
| **Total** | **5,558,691** | **4,666,062** | **404,058** | **488,571** | **724,963** |

The difference is **236,392 fils** — Talabat 204,462 plus Beanz 31,930 — which
is *exactly* the figure B4-2 found was reducing no month's profit. The same
money was invisible to the P&L and subtracted twice from the receivable, and one
typing decision settles both. It cannot be had both ways: a charge typed as a
subscription reduces profit **and** retires the receivable; one left as a
per-order commission does neither. That is what one shared predicate buys.

For context on the other direction: the Money overview's "still owed" read
**5,558,691** fils before B4-4, because the gross pending sum counted every day
ever accrued as still incoming. The true receivable is 724,963 — 13% of it.
`sumPendingSettlements` has been deleted; the cash-flow projection used to get a
sensible answer only by subtracting that figure back out again, two terms that
cancelled by construction.

#### BenefitPay, which this makes visible but cannot settle

BenefitPay now shows **123 outstanding days, 205,831 fils, nothing received
since 2026-07-31** — every one of them flagged over 30 days old, the oldest
about 155 days. That is the single largest unexplained receivable and the
software can now name every day in it.

What it still **cannot** do is say whether the rail has genuinely not paid or
the receipts reached the bank and were never entered. That needs the bank
statement from 2026-09-17 onward (A4), which is owner input, not code. Recorded
here rather than resolved; the list is what makes the question answerable.

#### What the roadmap asked for that turned out to be moot

`settlement_reconcile` cash movements were flagged as untraceable for carrying
no `source_id`. Production holds **zero** of them — the path that would create
one was never used, and it is now deleted. Nothing to retrofit. Said plainly in
the migration rather than fixed invisibly.

#### `actual_fils` → `retired_fils`, and a status that cannot lie

A rename, not a column beside it. `actual_fils` meant the cash that arrived;
the new figure is how much of the day has been retired, which includes a fee the
provider kept. A card day can be fully settled with the processor's cut making
up the difference, so those are different quantities, and the rename made the
compiler find every reader — as with `fee_fils` → `accrued_fee_fils` in B4-3.

`settlements.status` stays **stored** where B4-2's invoice status is derived, and
for a stated reason: it is indexed, read by the accrual recompute and the
closing-edit guard, and a receivable is walked far more often than it is
written. The answer to "a stored status is a second copy of a sum" is not always
to derive it — here the database **refuses to let the two disagree**:

```sql
CHECK ((status <> 'received' OR retired_fils >= expected_fils)
   AND (status <> 'pending'  OR retired_fils <  expected_fils
        OR expected_fils = 0))
```

Written as two one-directional implications, because a `CASE` whose result can
be NULL is accepted by Postgres — which `settlement_payments_fee_kind` had just
demonstrated.

#### B0 — deleting a receipt is one transaction

Un-retire the days, reverse the bank cash-in, delete the entry.
`delete_settlement_payment` does all three or none. The old path did them as
separate calls **with the delete first**, so a failure afterwards left money in
the bank and days marked received with no record behind them.
`delete_settlement` likewise refuses a day money has been allocated to — the
receipt is the record to correct — and reverses the per-settlement movement the
retired confirm path used to post, which `removeSettlement` used to leave
behind.

#### Changes

- **`supabase/migrations/20260810_settlement_allocations.sql`** (new) — the
  rename and its CHECK, `settlement_allocations` (RLS owner-only),
  `fee_is_additional_to_accrual`, `allocate_settlement_payment`,
  `unallocate_settlement_payment`, `delete_settlement_payment`,
  `delete_settlement`, and the historical replay.
- **`src/repositories/settlement-allocations.ts`** (new) — the four RPCs and the
  allocation reads.
- **`src/repositories/settlements.ts`** — `retiredFils` in the mapper;
  `confirmSettlementReceived`, `deleteSettlement` and `sumPendingSettlements`
  deleted, each with a note saying why.
- **`src/repositories/settlement-payments.ts`** — `getSettlementPayment` and
  `deleteSettlementPayment` deleted.
- **`src/services/money.ts`** — `confirmSettlement` and `reconcileSettlements`
  deleted; `recordPayout` and `recordCommission` allocate and return the
  remainder; `removeSettlementPayment` and `removeSettlement` go through the
  atomic functions; `getSettlementLedgers` builds `stillOwedFils` and
  `outstandingDays` from the days themselves; the projection's cancelling terms
  removed.
- **`src/lib/validators/money.ts`** — optional `settlementIds` on a payout;
  `settlementConfirmSchema` and `settlementReconcileSchema` deleted.
- **Routes** — `POST /api/money/settlements/reconcile` and `PATCH
  /api/money/settlements/[id]` removed; the payments route returns
  `unallocatedFils`.
- **UI** — an outstanding-days panel on every settlement ledger: count, how
  many over 30 days, per-day accrued / settled / outstanding / age with aged
  days in red, five shown by default. The payout form explains unmatched money
  instead of saving silently. The summary's "Over-received" state is gone — the
  figure cannot go negative now, and the discrepancy is attached to the payout
  that caused it.

#### Verification of B4-1

- Typecheck clean, lint 0 errors (4 warnings, 3 pre-existing), **488 tests in 48
  files**, **12 SQL files** green including the new `settlement_allocations.sql`
  (16 cases), **5 backfill files** green including its 8 assertions, types
  regenerated from the isolated cluster (37 tables, 21 functions), `next build`
  compiles.
- The SQL cases prove: oldest-first with the last day split; a day dated by the
  receipt that finished it; automatic matching refusing to reach past the
  receipt's date while an explicit choice is honoured; a kept fee settling the
  gross it was kept from; a per-order commission retiring nothing; a receipt
  refusing to be allocated twice; an undo restoring the day exactly; a day
  part-paid by two receipts tracking each; deletion un-retiring and reversing
  together; an allocated day refusing to be deleted; the status CHECK rejecting
  a lie; a worker blocked under a real role switch; and the functions granted
  rather than public.
- The backfill replays 4 receipts in the fixture and reports the one that
  matched nothing. It asserts the card receivable survives **to the fil**, that
  the delivery one is corrected rather than preserved, that no day or receipt is
  over-allocated, that `retired_fils` agrees with the allocation rows for every
  day, and that **no cash movement was posted** — a reconstruction that credited
  the bank would have double-counted every payout.
- **Two tests had to be rewritten rather than kept.** Five ledger cases asserted
  the pooled subtraction, which no longer exists; they now assert what the
  service decides (that it asks for the allocation, and that the ledger reads
  each day's own retired figure from seeded fixtures), with the database
  behaviour proved in SQL. The one asserting a negative still-owed is replaced
  by one asserting the remainder comes back from the allocation instead. The
  delivery double-subtraction is pinned **both ways**, so neither case can pass
  by the ledger ignoring every charge.
- Isolating the SQL test mattered: run on the `card` channel it failed, because
  FIFO allocation reached the days other files had left pending in the shared
  cluster. Each block now uses a delivery platform of its own, matched exactly.

### Phase 8 summary

B4-4 (dates on every settlement row), B4-3 (effective-dated rates and a
correction for past accruals), B4-2 (typed fee kinds that reach the P&L) and
B4-1 (receipts retiring accruals, real dated receivables) are complete. Delivery
and settlement accounting now has: a date on every row a report filters on, the
rate that applied on the day, a type on every charge that decides one way
whether it is additional to the accrual, and a receivable that names the days
behind it.

## Phase 9 — Liabilities and reporting (B5) · COMPLETE

### B5-1 — a dated opening balance per account · COMPLETE

A general accounting feature: onboarding an account that already held
something, recording the float the register started with, opening a new set of
books. A ledger that starts at zero can only describe money it has watched move.

**It seeds nothing, and that is the point.** The audit established that the
register reconciles to the fil from its recorded movements alone
(558,200 + 517,060 − 99,500 − 526,165 − 491,024 = −41,429), and the roadmap is
unambiguous that no opening balance or plug figure is to be invented to make the
numbers agree. Both accounts begin with none. The panel says in as many words
that an opening balance is not for closing a gap — a balance check is, and it
records what the difference was — because an invented opening figure is one no
later count can tell apart from real cash.

#### It posts a cash movement, and that is why it is correct everywhere

Every account balance in this codebase derives from `cash_movements`:
`getCashPosition`, `getRegisterBalance`, `getBankBalance`, `getBalanceAsOf`, the
drawer reconciliation and the closing's expected cash all sum that one table. An
opening balance held only in a table of its own would have to be added to each
by hand, and the first reader that forgot it would report a different balance for
the same account than its neighbour — the exact divergence under remediation.

So the declaration lives in `account_opening_balances` with its author, date and
note, and posts one tagged `opening_balance` movement. Every balance path picks
it up with no change at all. That is the shape `balance_adjustments` already
uses and the pattern the roadmap asks to be reused. The movement carries
`affects_pl = false`: writing down what was already in the till is not a month's
income.

#### One per account, not one per period — a deviation, with a reason

The roadmap described a dated opening balance "for starting a new financial
year". In a continuous ledger a second one **double-counts**: the new year's
opening figure *is* the old year's closing figure, already present as the
movements that produced it, so adding it again overstates the account by a whole
year's trading.

`UNIQUE (account)` makes that impossible rather than merely discouraged, and
`record_opening_balance` upserts — a change replaces the declaration and
rewrites its single movement. What a year boundary actually needs is a period
close and lock, which is B5-2's job. The date is kept and load-bearing: a
balance as at a day before the float existed must not include it.

Replacing rewrites rather than posting a reversal pair, for the same reason as
the expense edit in B2-1: a reversal dated today would leave every historical
balance between the two dates wrong, and three ledger rows to say "the till
started with 50" is unreadable for a daily user.

#### Zero is an answer

`amount_fils = 0` is recorded as a declaration and posts no movement. It means
the owner checked and the account started empty, which is not the same as never
having set one — the same distinction B2-6 preserves for a legitimate zero cash
count (requirement 4). A negative is accepted on either account, because a bank
account can genuinely open overdrawn and refusing it would be a rule about
reality rather than about accounting.

#### Changes

- **`supabase/migrations/20260811_opening_balances.sql`** (new) —
  `account_opening_balances` (RLS owner-only, `UNIQUE (account)`),
  `record_opening_balance` (upsert + movement rewrite, one transaction),
  `delete_opening_balance` (reverses the movement).
- **`src/repositories/opening-balances.ts`** (new).
- **`src/services/money.ts`** — `getOpeningBalances` (answers for both accounts
  whether or not either has one), `setOpeningBalance`, `removeOpeningBalance`;
  `opening_balance` added to `describeSource` so B2-3's refusal names it.
- **`src/lib/validators/money.ts`** — `openingBalanceSchema`, the one money
  field in the file that is deliberately signed.
- **`src/app/api/money/opening-balance/route.ts`** (new) — PUT and DELETE.
- **`src/features/money/opening-balance-panel.tsx`** (new) — on the existing
  Adjust Balances page, beside the balance check, because the two answer
  neighbouring questions. No new route or nav (requirement 5).

#### Verification of B5-1

- Typecheck clean, lint 0 errors (4 warnings, 3 pre-existing), **494 tests in 49
  files**, **13 SQL files** green including the new `opening_balance.sql` (11
  cases), 5 backfill files green, types regenerated from the isolated cluster
  (38 tables, 23 functions), `next build` compiles.
- The SQL cases prove: the migration invents none; one posts exactly one tagged
  movement and moves the balance by the ledger route; it never affects profit; a
  float is invisible to a balance as at a date before it existed; **a second
  entry replaces rather than stacks**, leaving one movement and the balance up by
  the new figure only; zero is recorded and posts nothing; a negative posts an
  `out`; an unknown account is refused; removing it returns the account to
  exactly its earlier figure; deleting a missing one says so; and a worker is
  blocked under a real role switch with the functions granted rather than public.

### B5-2a — real accounts payable

#### The problem

`getPayables` returned unpaid **purchases** only, so an unpaid expense appeared
in no total on any screen: not the Payables tab, not the cash-flow projection's
outgoings, not the overview's payables tile. 415.000 BHD of unpaid purchases
looked like the whole of what the shop owed.

The *state* already existed — B2-5 gave expenses `recognised_on`, `due_on` and
`paid_on`, and `recordExpense` posts no cash movement when `paid_on` is NULL, so
an unpaid bill genuinely has not touched an account. Nothing read it.

#### What was built

`Payable` is one shape for both kinds, because "what do I owe" is one question.
`getPayables` now answers it completely — including resolving the supplier name,
so the page is handed an answer rather than a list to finish assembling. A
purchase is recognised on the day the goods landed, or the day the order was
placed if they have not; **never `created_at`**, which on a backdated entry is
the day the row was typed.

`src/lib/calculations/payables.ts` holds the ageing: `overdue` / `due_soon` /
`later` / `undated`, measured against a date that is **passed in** rather than
read from the clock — measuring against "now" is what made a backdated balance
check compare the past against today's books (B2-6). A bill due today is owed,
not late. A payable with no due date is **kept and marked undated**: most
purchases in the live data have none, dropping them would hide real liabilities,
and inventing a date would make them sort as though something were known.

`payExpense` marks one paid. It is a narrow wrapper over the same atomic
`update_expense_with_movement` an edit uses, carrying the existing values
through — paying *is* an edit that fills in `paid_on`, and routing it through one
function is what keeps the movement and the record in step. The method can
change, because how a bill is actually settled is often unknown when it is
recorded, and the method decides which account is debited — the September fault
this phase exists for. So the pay form names the target account, shows current →
projected, and asks an explicit confirmation before overdrawing the register:
the same three safeguards B2-2 put on every other form that moves money out.

#### Changes

- **`src/lib/calculations/payables.ts`** (new) — `bucketOf`, `daysOverdue`,
  `ageingOf`, `DUE_SOON_DAYS`. 13 tests.
- **`src/repositories/expenses.ts`** — `listUnpaidExpenses` (no lines: payable
  is about what and when, and a bill is no more owed for having three lines).
- **`src/services/money.ts`** — `getPayables` returns `Payable[]` for both
  kinds, `getPayablesAgeing`, `payExpense`. 15 tests.
- **`src/lib/validators/money.ts`** — `expensePaySchema`, with no default method.
- **`src/app/api/money/expenses/[id]/pay/route.ts`** (new).
- **`src/features/money/payables-view.tsx`** (new) — replaces the purchase
  table on the existing Payables tab: four ageing tiles, grouped rows with days
  late, and the pay form. No new route or nav (requirement 5).
- **`src/test-stubs/fake-supabase.ts`** — `.is()`, which the stub lacked. It is
  the only way to filter on NULL (`.eq(col, null)` compares with `=` and matches
  nothing), so accounts payable could not be read without it.
- **`src/repositories/settlements.ts`** — `getSettlement` deleted: its only
  callers went with B4-1's confirm path, and an unused read on a table with an
  allocation invariant is an invitation to work around the invariant.

#### Verification of B5-2a

- Typecheck clean, lint back to 0 errors and the **3 pre-existing** warnings,
  **518 tests in 51 files** (13 ageing, 15 payables-service), 13 SQL files and 5
  backfill files still green, `next build` compiles.
- The ageing tests assert the four groups **partition** the input — nothing
  counted twice, nothing lost — which is what makes the four tiles add up to
  what is owed. One asserts the same bill is `later`, `due_soon` and `overdue`
  on three different as-at dates, so the figure cannot quietly become
  clock-dependent.
- The service tests assert an unpaid expense appears and a paid one does not,
  that a voided purchase is excluded, that a supplier-less purchase is kept, and
  that paying goes through the atomic function with the cost **staying in its own
  period** while the money moves on the date given.

### B5-2b — owner capital as a type, not a word

#### The problem

The owner has put 517.060 BHD into this shop. The books know it only as three
manual cash movements whose `reason` column happens to read the free-text string
`Owner injection`. A 20.000 BHD draw was taken through the worker cash-out
screen, where it reads `took cash sent boss benefit (Jassim)` and is
indistinguishable, to the database, from paying a plumber. Grounded afresh
against live data, not taken from the audit: three rows, 517,060 fils, all on
2026-07-01, `affects_pl = false`; two `register_cash_outs` rows of 20,000 each,
one voided and one approved.

Three consequences, all of them real:

1. **Nothing can total it.** Asking "how much of my own money is in this shop"
   means matching a string. The form offered `Owner injection` in a dropdown,
   but the API accepts any non-empty text, so `owner injection`, `my money` and
   a typo were all equally valid and none of them added up.
2. **The P&L flag was a free checkbox on the same form.** A contribution saved
   with `affects_pl = true` becomes revenue; a withdrawal becomes an expense.
   The fault this remediation exists for was a wrong default on a dropdown, so a
   checkbox that can turn the owner's own money into profit is not theoretical.
3. **It is the figure that explains the business.** The accounts show a 749.464
   BHD loss and −288.836 BHD on hand. Neither says where the shop's money came
   from. Net capital introduced is the line that joins them.

#### What was built

`owner_capital_entries` — `kind` (contribution / withdrawal, nothing else: a
third kind would be a loan, which is a liability and belongs with payables),
account, a **positive** amount with the direction carried by `kind`, the date
the money moved, and `adopted_movement`. Owner-only RLS. Each entry owns exactly
one tagged `owner_capital` cash movement, so every existing balance path picks
it up unchanged — the same shape as `balance_adjustments` and B5-1's opening
balances.

**Capital can never reach the P&L, and the database says so**, not the code:

```sql
CHECK (source_type IS DISTINCT FROM 'owner_capital' OR affects_pl IS NOT TRUE)
```

Written NULL-safe deliberately. `affects_pl` is NOT NULL today, so
`affects_pl = false` would do; if a later migration relaxes that, `= false` on a
NULL yields NULL and **Postgres accepts a row whose CHECK is NULL** — the exact
trap that let an untyped platform charge through the `fee_kind` constraint in
B4-2. That is three-valued logic's third bug in this remediation, so this one is
written in a form that cannot return NULL. Proved load-bearing: dropping the
constraint fails SQL case 5.

**`classify_cash_movement_as_capital` is the interesting one.** The shop's
existing owner money is already in the ledger, already in every balance and
every closed month. So classifying **adopts** the movement: it creates the entry
and re-tags the row. It posts nothing and deletes nothing — the money moved when
it moved, for the amount it moved, and only the label was missing. Deleting and
re-posting would replace a correct row with a newer one saying the same thing;
posting a second would double the money.

It takes **no kind parameter**. An `in` movement can only be a contribution and
an `out` movement can only be a withdrawal, so the kind is read off the
movement; amount, account and date come from it too. The entry is incapable of
disagreeing with the money it describes, and the UI is one button whose label
states which it is. A movement already carrying a `source_type` is refused —
stealing it would leave an expense or a settlement pointing at a movement that
no longer points back. A movement marked as affecting profit is refused rather
than silently cleared: the owner has already read that figure in a report.

`adopted_movement` decides what removal means, and both directions are
destructive if confused:

| Entry | Remove |
|---|---|
| posted its own movement | the movement goes too — it existed only because this record said so |
| adopted an existing one | it stays, un-labelled — the money genuinely moved |

Deleting an adopted movement would destroy a genuine recorded payment, which is
exactly how the 20.000 BHD withdrawal lost its ledger entry (B2-3). Removing a
label must never destroy a movement.

**This migration classifies nothing.** The three injection movements and the
20.000 draw stay as they are. Reclassifying them is a historical correction
(Part A, phase 5, owner-approved), and a migration that string-matched
`Owner injection` would be doing by guess what requirement 4 says must be done
by decision. The owner classifies each movement themselves, one click at a time,
and can undo it — because the operation moves no money. Same discipline as
B5-1's opening balances, which also seed nothing.

The candidate list is **not filtered by what the reason says**. Matching
`Owner injection` would miss `owner injection` and a typo, and would present a
movement the owner never meant as capital as though the software had decided.
There are five unlabelled movements in the live data, so the complete list is
also the short one.

#### The bridge figure

`fundingGapFils` = `opening + net capital − money on hand`. Every fil in an
account arrived one of three ways — already there, put in by the owner, or
brought in by trading — so rearranging that identity gives exactly the net cash
trading has consumed. On the live figures: 497.060 put in, −288.836 on hand,
**785.896 BHD has left the accounts**.

It is **not** labelled a loss, and the UI says so in words: cash also leaves
into stock on the shelves and into sales the delivery apps have not paid for,
and both come back. Mislabelling a figure is the fault B5-3 exists to fix
("Gross sales" is net revenue), so this one is named for what it is. The opening
balance is in the formula although both accounts have none today: the moment
B5-1's feature is used, omitting it would overstate the gap by the float.

#### Changes

- **`supabase/migrations/20260812_owner_capital.sql`** (new) — the table, the
  P&L constraint, `record_owner_capital`, `classify_cash_movement_as_capital`,
  `delete_owner_capital`. Seeds and classifies nothing.
- **`src/lib/calculations/owner-capital.ts`** (new) — `capitalPositionOf`,
  `fundingGapFils`. 9 tests.
- **`src/repositories/owner-capital.ts`** (new) — all three writes go through
  the Postgres functions.
- **`src/services/money.ts`** — `getOwnerCapital`, `getCapitalPosition`,
  `getCapitalOverview`, `getUnclassifiedMovements`, `recordOwnerCapital`,
  `classifyMovementAsCapital`, `removeOwnerCapital`; `netCapitalFils` on
  `MoneySummary`; `owner_capital` in `describeSource`. 14 tests.
- **`src/lib/validators/money.ts`** — `ownerCapitalSchema` (no `affectsPl`
  field: capital is never trading, and offering the choice is how 517.060 BHD
  could have been booked as revenue), `capitalClassifySchema` (a note and
  nothing else).
- **`src/app/api/money/capital/route.ts`**,
  **`.../capital/[id]/route.ts`**,
  **`.../cash-movements/[id]/classify/route.ts`** (new).
- **`src/features/money/capital-panel.tsx`** (new) — on the existing Cash Log
  tab, above the movements it describes and beside the ones awaiting a label. No
  new route, no nav change (requirement 5). The withdrawal form reuses the three
  B2-2 safeguards: named account, current → projected, explicit overdraw
  confirmation.
- **`src/features/money/money-dashboard.tsx`** — the panel on Cash Log, and one
  "My own money in" tile on the Overview beside the figures it explains.
- **`src/features/money/cash-movement-form.tsx`** — `Owner injection` and
  `Owner withdrawal` **removed** from the generic reason lists. Leaving a second
  route in would recreate the problem: two ways to record one thing, one of them
  with an "Affects P&L" checkbox a few lines below.
- **`src/types/database.ts`** — regenerated from the dev cluster: 39 tables,
  26 functions.

#### Verification of B5-2b

- Typecheck clean, lint 0 errors and the **3 pre-existing** warnings, **541
  tests in 53 files**, **14 SQL files** and 5 backfill files green, `next build`
  compiles with the three new routes.
- **18 SQL cases** against a real Postgres, including: the balance measured
  before and after a classification and required not to move by one fil; the
  movement's row identity checked so it is adopted rather than replaced; the
  entry's kind, amount, account and date each checked against the movement they
  came from; removal asserted to take a self-posted movement and to **keep** an
  adopted one; a worker refused by RLS under `set local role authenticated`
  (the suite runs as superuser, so a JWT claim alone proves nothing).
- All three new application guards were proved able to fail: dropping the
  `affects_pl` filter, the `source_type` filter, or the opening balance from the
  funding gap each fails a named test.

### B5-2c — bank reconciliation: explain the gap instead of writing it off

#### The problem, measured

"Adjust Balances" (B2-6) asks what an account really holds, logs the difference
and posts it. That is a balance **check**, and it is useful. It is not a
reconciliation, because it cannot say *which transactions* the difference is
made of — so the difference becomes one lump with a note.

Both bank checks in five months did exactly that:

| Date | Expected | Counted | Diff | Note |
|---|---:|---:|---:|---|
| 2026-08-06 | 282,684 | 280,356 | −2,328 | "end of july check" |
| 2026-09-17 | 591,771 | 420,000 | −171,771 | "170 bhd old brazil beans bill" |

Queried against the live ledger: those two movements are the **whole** of the
Profit report's "other P&L" line — `affects_pl` and not an expense returns
exactly two rows, 174,099 fils out. So **174.099 BHD of this shop's recorded
loss is, in substance, "we do not know"**.

Look closely at the second. The owner named a 170 BHD bill; the gap was 171.771.
**Even their own explanation leaves 1,771 fils unaccounted for**, and it went
into the loss unnoticed because there was nothing to subtract it from. And the
170 BHD was presumably a real supplier bill: as a write-off it sits in "other"
in September, where as an expense it would have been in the right category in
the month it belonged to.

#### What a reconciliation adds

One fact per movement: **did the bank show it**. With that, a gap decomposes,
and each part has a different answer:

| | |
|---|---|
| in the books, not yet on the statement | an outstanding item. Fine. Wait. |
| on the statement, not in the books | a missing transaction. **Record it.** |
| neither | genuinely unexplained |

`cash_movements.cleared_on` carries it, so three figures stay apart:

```
book balance    = every movement up to the date      (what the books say)
cleared balance = movements the bank has shown        (what the bank says)
statement − cleared = what nothing in the books explains
```

A clean reconciliation is one where the last figure is zero. NULL is the
default, because nobody has checked any existing movement against a statement —
defaulting to a date would have the first reconciliation agree with the bank
about five months it never saw.

**This posts nothing. Deliberately.** The balance-adjustment path is still
there for a residue the owner decides to absorb, and it already asks for the
date and the P&L flag. A reconciliation that absorbed its own residue would be
the feature it replaces wearing a better name. Instead the page names the
residue and says where it should go — with the 174.099 BHD figure in the copy,
so the cost of writing it off is on screen at the moment of the decision.

#### Design notes

**`bank_reconciliations` stores its figures although both are derivable** —
the opposite of the rule applied everywhere else in this codebase, where a
derived total is never stored because it would be free to drift. Here the drift
**is** the finding: a movement dated before the statement date and entered
afterwards changes the book balance behind a completed reconciliation, so the
conclusion rests on numbers that no longer hold. Both figures are kept,
recomputed on read, and the difference is reported. `UNIQUE (account, as_of)`
— one statement date, one sign-off; re-doing it replaces it.

**Drift is measured at the sign-off's own date**, not the date being viewed.
Comparing it with a later date's figures would report a difference every time
anything happened afterwards, and the warning would mean nothing. Proved:
switching it to the viewed date fails that test.

**Removing a sign-off keeps every clearing mark.** They are facts about what the
bank showed, not property of the record that noted them down — the same
reasoning as B5-2b's labels keeping their cash movement. Un-clearing five
months of work because a conclusion was withdrawn would destroy the work
instead of the conclusion.

**A batch with one bad id clears none of it** (B0). The function validates every
id before it updates anything, so this holds today without needing a rollback;
the test asserts the observable property rather than the mechanism, so it keeps
holding if the validation moves — and fails loudly if the batch is ever split
into separate repository calls, which is how it would be lost.

The statement balance is **required and signed**. Required because a missing
balance treated as zero would report the whole account as unexplained; signed
because the live bank account is overdrawn and clamping at zero would make every
reconciliation of it report a gap the size of the overdraft.

#### Changes

- **`supabase/migrations/20260813_bank_reconciliation.sql`** (new) —
  `cash_movements.cleared_on`, `bank_reconciliations`,
  `complete_bank_reconciliation`, `unclear_cash_movement`,
  `delete_bank_reconciliation`. Marks nothing cleared.
- **`src/lib/calculations/reconciliation.ts`** (new) — `reconciliationOf`,
  `unexplainedFils`, `driftOf`. 12 tests.
- **`src/repositories/bank-reconciliations.ts`** (new);
  `clearedOn` on the cash-movement mapper.
- **`src/services/money.ts`** — `getReconciliationWorksheet`,
  `getBankReconciliations`, `completeReconciliation`, `unclearMovement`,
  `removeReconciliation`. 13 tests.
- **`src/lib/validators/money.ts`** — `reconciliationSchema`.
- **`src/app/api/money/reconciliation/route.ts`**, **`.../[id]/route.ts`**,
  **`.../cash-movements/[id]/unclear/route.ts`** (new).
- **`src/features/money/reconcile-view.tsx`** and
  **`src/app/(owner)/owner/money/reconcile/page.tsx`** (new) — account and
  statement date in the URL so the server computes for the date they belong to.
  Reached from a "Reconcile" button beside the existing "Adjust Balances" one on
  the Cash Log, exactly parallel to it. The owner bottom nav is untouched
  (requirement 5).
- **`src/types/database.ts`** — 40 tables, 29 functions.

#### Verification of B5-2c

- Typecheck clean, lint 0 errors and the **3 pre-existing** warnings, **566
  tests in 55 files**, **15 SQL files** and 5 backfill files green, `next build`
  compiles with the new page and two new routes.
- **16 SQL cases**, dated in 2025 — which no other test file uses — so the
  balances are asserted exactly rather than as deltas despite the shared
  cluster. Including: the live 171.771 shape decomposed, then the missing
  transaction recorded and the gap closing to zero **without a write-off**; an
  outstanding item asserted to be outstanding and **not** unexplained; a
  movement from the other account refused; one dated after the statement
  refused; a batch with one bad id clearing none; a sign-off surviving an
  un-tick with the two figures then disagreeing; deletion keeping the marks.
- The reconciliation identity `book − cleared === outstandingNet` is asserted in
  a unit test: it is what makes the three figures on screen add up, and without
  it the owner would see a gap with no list behind it — the situation that let
  174.099 BHD be written off.
- Both key guards proved able to fail: measuring drift at the viewed date, and
  counting a movement cleared on a *later* statement as cleared now, each fail a
  named test.

### B5-2d — period close and lock

#### Why this is a database rule and not a check in the services

A figure in a past month moves whenever anything dated into that month is
written, and this codebase has many such paths: an expense edit, a purchase
correction, a backdated cash movement, a count or waste entry with an
`effective_on` in a previous month, a cost restatement, a commission recompute,
a POS reprocess. The audit found one doing it for real — `confirmSettlement
Received` overwrote the accrued fee and raised the profit of a closed month
(B4-3).

A guard in the service layer would have to be added to every one of those paths
and to every path written later, and the first one that forgot would move a
closed month quietly. That is the exact failure this remediation is about:
agreement between places that have to remember each other.

So the rule is on the tables, as triggers. There is no path around it, including
a path nobody has written yet — proved by SQL cases that do a direct INSERT,
UPDATE and DELETE into a closed period from a writer that calls no service.

#### What is guarded, and what is deliberately still allowed

The **ledgers that carry the figures**, not every table that submits to them. A
waste approval, a count, a purchase payment and an EOD approval all write
`inventory_usage` or `cash_movements`, so guarding those two catches their
effects without a trigger on each submission table.

| Table | Dated by | Why |
|---|---|---|
| `cash_movements` | `occurred_on` | every balance, and the "other P&L" line |
| `expenses` | `recognised_on`, `paid_on` | the P&L period **and** the cash period |
| `expense_lines` | parent's `recognised_on` | the category breakdown (A3) |
| `inventory_usage` | `occurred_on` | COGS and losses |
| `daily_closings` | `report_date` | revenue |
| `daily_closing_delivery_lines` | parent's `report_date` | accrued commission |
| `settlement_payments` | `period_from`, `received_on` | recorded fees |

`daily_closing_delivery_lines` is not belt-and-braces: the commission recompute
(20260808) updates those lines and **does not always touch the parent closing**,
so without a guard of its own a recompute could change a locked month's
commission through the child table alone. A real hole, closed.

A table with two date columns is locked by the **earliest** of them, which is
exactly "does any of its dates fall in a closed period". That is what makes
B2-5's separation safe: a cost recognised in a closed March is refused, and so
is an arrears payment that left the bank in March for a later period.

**Still allowed, deliberately:** `cleared_on`, notes and reasons. A lock that
refused every write touching a locked row would make it impossible to reconcile
a closed month — and reconciling comes *after* closing, so it would break
B5-2c for exactly the months it is for. Each trigger is told which columns
matter and refuses only a change to one of those. Asserted, not assumed.

**Moving a row out of a locked period is refused too.** Re-dating March's
payment to May empties March of it; guarding only the destination would let a
closed month be changed by subtraction.

#### The bug the test found

`period_locks` orders on `seq`, a monotonic identity column, **not on
`created_at`**. `now()` returns the *transaction's* start time, so two lock
changes made in one transaction carry the same timestamp and the newer one
cannot be told from the older — the ordering fell back to whichever UUID sorted
higher. The first test to close a period, re-open it and close it again inside
one transaction failed with the books still closed. In production each change
is its own transaction and it would have looked correct indefinitely, which is
the worst way for an ordering bug to behave. The unit tests pin it with a
fixture whose rows deliberately share `created_at`; switching the repository
back to that column fails three of them.

#### Design notes

One row per **change**, not one per period. Books are closed in order, so a
single moving date is the whole state; a per-period table would permit March
closed, April open and May closed, which is not a state any accounting answer
could be given for. Re-opening is a new row, so the record that March was closed
on the 3rd survives its re-opening on the 10th — nothing is ever deleted.

`period_locks` is **readable by every authenticated user**, and that is
load-bearing rather than generous: the triggers run as whoever is writing, so a
worker submitting a waste entry whose session could not see the lock row would
find no lock and sail through. Writing is owner-only. There is an SQL case for
exactly that, under `set local role authenticated`.

Closing and re-opening go through **two functions**, not one taking a nullable
date, so a dropped field can never be read as "unlock everything".

**Noted for future migrations:** these triggers fire for every writer, a
migration included. A migration that must touch closed history has to lift the
lock, do the work and restore it. Recorded in the migration itself.

#### Changes

- **`supabase/migrations/20260814_period_lock.sql`** (new) — `period_locks`,
  `current_lock_through`, `earliest_date_in`,
  `refuse_write_in_locked_period`, `refuse_child_write_in_locked_period`, seven
  triggers, `set_period_lock`, `clear_period_lock`. **Closes no period.**
- **`src/repositories/period-locks.ts`** (new).
- **`src/services/money.ts`** — `getPeriodLockState`, `closePeriod`. 7 tests.
- **`src/lib/validators/money.ts`** — `periodLockSchema` (`lockedThrough`
  nullable, not optional).
- **`src/app/api/money/period-lock/route.ts`** (new).
- **`src/features/money/period-lock-panel.tsx`** (new) — at the end of the
  reconcile page, because that is the order the work happens in: check the
  month against the statement, then close it. Copy says the lock covers every
  account.
- **`src/features/money/money-dashboard.tsx`** — one line on the Overview
  saying whether a past month can still move, linking to the control.
- **`src/types/database.ts`** — 41 tables, 33 functions.

#### Verification of B5-2d

- Typecheck clean, lint 0 errors and the **3 pre-existing** warnings, **573
  tests in 56 files**, **16 SQL files** and 5 backfill files green, `next build`
  compiles.
- **18 SQL cases**, dated in 2024 (unused elsewhere) and clearing the lock at
  the end, since a lock left behind would make every later file in the shared
  cluster fail to write. Including: direct INSERT / UPDATE / DELETE each
  refused; a row refused in **both** directions across the boundary; an open
  period writing normally; a closed month still reconcilable and annotatable;
  COGS refused; an expense refused on either of its two dates; an unpaid
  expense belonging to no payment period; an expense line refused for both
  re-categorising and deleting; the A3 correction going through after a
  re-open; the history surviving a re-open; a worker's write refused under
  `set local role authenticated`.
- The ordering guard was proved able to fail, and found a genuine bug before it
  could reach production.

### B5-3a — saying what the numbers are

Four of B5-3's six items: the net-sales rename, the two disclosure-only
figures, one expense-category vocabulary, and the timezone fix. The two
diagnostics (B5-3b) follow separately.

#### "Gross sales" was net sales

`computeClosingFigures` adds the four **tendered** amounts — cash + card +
BenefitPay + delivery — which is the money the shop was actually paid. The
discount the worker records sits in its own column and was never inside that
total. So the figure was net sales, labelled gross, with 681.291 BHD of
discounts over the audited period sitting next to it looking like something
still to be deducted.

Renamed end to end: `grossSalesFils` → `netSalesFils` across 15 TypeScript
files, and the column `daily_closings.gross_sales_fils` → `net_sales_fils` in
`20260815_net_sales_rename.sql`. `grossProfitFils` is untouched — gross profit
is legitimately gross, being net sales less COGS.

**A rename does not reach inside a database.** Two places hold the old name as
*text* and neither errors when it goes stale:

1. **plpgsql bodies.** `update_daily_closing_with_effects` assigns to the
   column by name in a body stored as text and parsed at call time, so
   `ALTER TABLE … RENAME COLUMN` leaves it assigning to a column that no longer
   exists. It fails loudly at the next closing edit, so it is recreated in the
   migration, unchanged apart from the name and the matching JSONB key.
2. **The period-lock trigger's `TG_ARGV`.** This one fails *silently*, which is
   worse. The guarded columns are plain strings, and the change test is
   `(v_old -> col) IS DISTINCT FROM (v_new -> col)`. For a column that is no
   longer there both sides are NULL, `IS DISTINCT FROM` is false, and the guard
   concludes nothing changed — so every edit to a closed day's revenue would
   have been waved through. A fifth sighting of the three-valued-logic trap,
   and the first where the wrong answer is invisible.

`period_lock.sql` had no `daily_closings` case at all, so nothing would have
caught it. Three were added (net sales cannot be re-stated, a closed day cannot
be un-approved, annotating one is still allowed) and **proved able to fail**:
with `gross_sales_fils` put back in the trigger's argument list the suite reports
`ERROR: a closed day's net sales were re-stated`.

The CHECK constraint needed nothing — Postgres stores the expression as a parsed
tree, so it follows the column. Its *name* is text, so it is renamed too, or the
next person to hit the constraint is told about a column that does not exist.

#### Discounts and cash variance: disclosure, not P&L

Both are shown on the Profit page and absent from the rollup. Neither was
documented, which is how a later reader "fixes" one by adding it in.

- **Discount (681.291 BHD).** Not subtracted, because it never was in revenue:
  the tendered total is already net of it. Subtracting would remove the money
  twice; adding would invent revenue the shop never took. It is a pricing
  figure, not a P&L line.
- **Cash variance.** Whether a shortage is a loss is the owner's decision
  through a reconciliation, which posts its own tagged, reversible movement. An
  arithmetic side effect must not make that decision.

Documented on `RevenueReport` and at the `profit.ts` call site, and pinned by
six tests: two periods differing **only** in discount must report the same net
profit; likewise a shortage, an overage, and an uncounted drawer. The last test
states the rollup as an identity —
`netProfit === netSales − cogs − expenses − fees − losses + otherPl` — so a
seventh term added to it fails whatever the numbers are.

The UI now says so where the figures appear: "681.291 BHD given as discounts
(already out of this total)" and "cash variance −3.000 BHD (not in profit)".

#### One expense-category vocabulary

There were two disjoint lists. `EXPENSE_CATEGORIES` (Utilities, Maintenance,
Cleaning, Marketing, Transport, Other) drove the manual expense form;
`RECURRING_TYPES` (Rent, Salaries, Supplier, Subscription, Installment, Other)
drove recurring costs — and `markRecurringPaid` copies a recurring cost's
`cost_type` straight into `expense_lines.category`. So the expenses table holds
values from both lists, and the expense form could not show, offer or correct
five of them.

Not theoretical: **3,380,000 of 4,411,256 fils of expense lines (76.6%) are in
Rent and Salaries**, neither of which the expense form could display. Audit
finding A3 — a 250,000 fils monthly salary filed as Rent — was therefore
**uncorrectable through the edit path**, because the right answer was not in the
dropdown. B2-1 built a safe edit path and the vocabulary made it unusable for
the one correction it was built for.

Merged into one 11-value list, Rent first so the recurring form's default
(`[0]`) is unchanged by the merge, Other last. Six tests guard it, including
that the two constants are the same object.

**And the manual expense form now has no default category**, for the reason
B2-2 removed the default payment method: a silent default on a classification
is how a salary becomes rent. The form refuses to save a line that has money
and no category. An expense already holding a value outside the vocabulary
stays editable — `categoryOptionsFor` adds that value to its own dropdown — so
opening an old expense to fix something else cannot silently re-categorise it.
The validator deliberately stays `z.string().min(1)` rather than becoming
`z.enum`, for the same reason; a note in the file says so, because tightening it
looks like an improvement.

#### Timezone: three hours of entries on the wrong day

`occurred_at` and `created_at` are `timestamptz`, and eight queries filtered
them with naive strings (`.gte("occurred_at", "2026-12-05T00:00:00")`). Postgres
reads a zoneless timestamp in the session zone, which is UTC, so every "Bahrain
day" was being asked as 03:00 that day to 02:59 the next. Anything logged
between midnight and 03:00 landed on the previous day, and a worker's own
"today" list would not show what they had just entered.

`bahrainDayRange(date)` and `bahrainPeriodRange(period)` in `src/lib/dates.ts`
return half-open instant ranges with an explicit `+03:00`. Bahrain is UTC+3 all
year with no daylight saving, so a fixed offset is correct and stays correct —
in a DST zone this would need the zone name and would be wrong twice a year. The
old windows also closed at `T23:59:59.999`, dropping the final millisecond;
half-open fixes that too.

Converted: three windows in `complimentary.ts` (one of which feeds the
complimentary cost inside COGS on the Profit report, so at a month boundary an
after-midnight giveaway was moving between months), two in `waste.ts`, two in
`register-cash-outs.ts`. Eleven tests, including that consecutive days share a
boundary instant exactly — no gap, no overlap.

**Misattributed nothing yet**: `complimentary_logs` is empty, and of 56 waste
rows none falls in the 00:00–03:00 Bahrain window. The bug was live and
unexercised.

#### Files

- **New:** `supabase/migrations/20260815_net_sales_rename.sql`,
  `src/types/expense-categories.test.ts`.
- **Modified:** `src/lib/dates.ts` + `dates.test.ts`,
  `src/repositories/complimentary.ts`, `waste.ts`, `register-cash-outs.ts`,
  `src/types/money.ts`, `reports.ts`, `closing.ts`, `database.ts`,
  `src/lib/validators/money.ts`, `src/services/profit.ts`,
  `daily-closing.ts`, `src/repositories/daily-closing.ts`,
  `src/features/money/expense-form.tsx`, `recurring-form.tsx`,
  `src/features/profit/profit-report-view.tsx`,
  `src/features/worker/closing-wizard.tsx`,
  `src/features/closing/closing-form.tsx`, `closing-list.tsx`,
  `src/features/reviews/review-list.tsx`, `supabase/tests/period_lock.sql`,
  `closing_approval.sql`, `optional_cash_count.sql`,
  `commission_recompute.sql`, and four test files.
- Also fixed in passing: `recurring-form.tsx` defaulted its due date from
  `new Date().toISOString()` (UTC), the same bug class as above.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **596 tests in 57 files pass** (23 new) · all **16 SQL files** pass on the
  isolated cluster · `next build` compiles · `npm run db:types` regenerated from
  the dev cluster (41 tables, 4 views, 3 enums, 33 functions).
- The stale-trigger-column failure was reproduced deliberately and reported by
  the suite.

### B5-3b — two diagnostics the reports could not give themselves

B5-3's last two items. Both report; neither corrects anything.

#### A day of revenue with no cost behind it

Revenue comes from approved Daily Closings and COGS from `inventory_usage`.
Those are different acts by different people — a worker closes the day, someone
uploads the POS Sales By Item file — so either can happen without the other.
When the closing lands alone the day shows **full revenue at zero cost**, and
nothing on the Profit page says so, because the arithmetic is as consistent as
ever. It is the inputs that are incomplete.

Verified on live data, whole history: **157 approved closings, 156 deducted
imports, 158 live imports, 156 days with POS cost.** Exactly one day is
genuinely wrong — **2026-12-04**: 42,930 fils of approved revenue over 17
orders, one import at `status = 'processed'` with **`inventory_deducted =
false`**, and zero usage rows. The flag has been in the schema all along and
nothing read it.

**Correcting an earlier note in this file**, which said the roadmap's
`importsCount` vs `closingsCount` check "reads 157 = 157, all clear". It does
not: `importsCount` counts only *deducted* imports, so it reads 156 against 157
and would fire. It is still the weaker check, for reasons that are about shape
rather than this one day — it compares totals rather than matching day to day,
so a day with two uploads silently offsets a day with none (the live data has
158 live imports against 157 closings, so days with two uploads exist), and
when it does fire it cannot say which day or how much revenue is affected.
`cogsCoverageOf` matches day by day and asks whether the cost actually landed.

Three problems are distinguished, because the remedy differs: no file uploaded,
a file whose deduction never ran, and a deduction that ran and matched nothing
(unmapped POS items). Waste and count variances are dated into the period too
and are **not** accepted as a day's cost of sales — they are losses, not the
cost of what was sold.

**2026-12-05 is deliberately not flagged**: its import is `pending` and its
closing is `needs_review`. That is the evening's work in flight, and a warning
there would cry wolf every day. Only an *approved* closing counts, because only
then is the revenue official.

The mirror image is reported too, more quietly: POS cost on a day with no
approved closing understates profit, and usually means the closing is still in
Owner Review.

#### Items that make every figure wrong without looking broken

`inventory_items.category` is free text, so one real category exists under
several spellings and every per-category figure splits between them:

| Spelling | Items | In recipes | At zero cost |
|---|---:|---:|---:|
| `Packaging` | 4 | 4 | 0 |
| `Packiging` | 18 | 17 | **5** |
| `syrup` | 9 | 9 | 0 |
| `Syrup` | 3 | 3 | 0 |
| `Utensils` | 1 | 1 | 0 |
| `utinsels` | 1 | 1 | 0 |

Plus one item with no category at all, which is in a recipe.

**This corrects a finding in the audit itself.** The audit reported "only 4
packaging items appear in any recipe across 151 products" and read it as
230–350 BHD/period of packaging cost missing from recipes. It was reading one
spelling. **Twenty-one of the twenty-two packaging items are in recipes.** The
real fault is that five of them cost nothing, so they add nothing to the
products that use them. No per-order packaging add-on is wanted or built —
requirement 7 forbids a second deduction path, and recipes already carry the
cost correctly for every item that has one.

Detection is Levenshtein distance on the lowercased name, with the tolerance
scaled by length: 0 below five characters, 1 below eight, 2 above. Case folding
alone would catch `syrup`/`Syrup` and miss both of the others; a flat tolerance
of 1 would merge `Tea` and `Sea`. The live category list is a test fixture, so
the detector is judged on real data: it must find exactly those three pairs and
invent nothing among the eight categories spelt one way.

Neither fault is corrected automatically. Merging two spellings or filling in a
missing cost is a decision about the shop's own data, and a wrong guess
propagates into COGS, margins and the Profit report everywhere.

#### Where they appear

- **Profit page**, above the P&L rollup rather than below it — the warning
  changes how to read the tiles, so it comes before them in reading order:
  "One day of sales has no cost behind it · 42.930 BHD … the profit figures are
  higher than the truth by that day's cost of sales."
- **Inventory Insights**, at the top: "Worth tidying in your items", with the
  zero-cost items linked to their detail pages and each clash's spellings and
  counts side by side.

Both reuse the existing amber-notice pattern (`border-amber-200 bg-amber-50`,
`AlertTriangle` at 18) and `Card`, and both render nothing when there is nothing
to say. Checked at 900px and 390px against a temporary preview route, which was
removed afterwards; the singular copy was wrong on first render ("1 day of sales
have no cost behind them", "those day' cost of sales") and is now two whole
sentences rather than stitched plural fragments.

#### Files

- **New:** `src/lib/calculations/cogs-coverage.ts` + test,
  `src/lib/calculations/data-quality.ts` + test,
  `src/services/cogs-coverage.test.ts`,
  `src/features/profit/coverage-warning.tsx`,
  `src/features/inventory/data-quality-panel.tsx`.
- **Modified:** `src/repositories/pos-imports.ts` (`listLiveImportsBetween`),
  `src/repositories/products.ts` (`listRecipeItemCounts`),
  `src/services/profit.ts`, `src/services/inventory-insights.ts`,
  `src/types/reports.ts`, `src/features/profit/profit-report-view.tsx`,
  `src/features/inventory/insights-view.tsx`.
- **Migrations:** none. Both diagnostics read what is already stored.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **629 tests in 60 files pass** (33 new) · 16 SQL files pass · `next build`
  compiles 91 pages · no console errors in the rendered panels.
- Every figure above was recomputed from the live database today, read-only,
  rather than carried over from the audit (requirement 6) — and doing so
  corrected two of my own earlier notes.

### Remaining in Phase 9

Nothing. Phase 9 is complete.

#### Noted while here, not fixed

- The 2026-06-30 register→bank deposit (491,024 fils) is **two untagged
  movements**, predating B2-3's `cash_transfer` tagging. `removeCashTransfer`
  cannot reverse them as a pair, and because B2-3's guard only refuses *tagged*
  movements, either leg can still be deleted on its own — leaving the two
  accounts permanently disagreeing by 491.024 BHD. Re-tagging them is a
  historical correction (phase 5).
- `register_cash_outs` has **no business date at all**, only `created_at`. The
  B2-5 separation of recognition from payment has not reached that table, so a
  cash-out submitted late is dated the day it was typed.

### Migrations awaiting the owner's approval

**Twenty** new, plus one edited, all tested on the isolated cluster. **None is
applied to production** (requirement 10).

| Migration | What it adds |
|---|---|
| `20260727_expense_edit.sql` | `expense_edits`, the atomic edit function, drops the `method` default |
| `20260728_expense_three_dates.sql` | `recognised_on` / `due_on` / `paid_on` + backfill |
| `20260729_idempotency_and_references.sql` | idempotency keys and payment references |
| `20260730_atomic_cash_transfer.sql` | `transfer_register_to_bank` |
| `20260731_expense_audit_integrity.sql` | append-only audit trail, audited delete |
| `20260801_optional_cash_count.sql` | `cash_counted_fils` nullable + the variance-needs-a-count CHECK |
| `20260802_atomic_closing_approval.sql` | `approve_daily_closing`, `update_daily_closing_with_effects`, internal `post_closing_effects` |
| `20260803_dated_balance_check.sql` | `record_balance_check` (dated expectation), `delete_balance_check` |
| `20260804_inventory_cost_history.sql` | `inventory_cost_history` + the three-step backfill |
| `20260805_atomic_purchase_edit.sql` | `update_purchase_with_effects`, internal `apply_stock_delta` |
| `20260806_cost_restatement.sql` | `cost_restatements`, `restatement_rows`, the three additive `inventory_usage` columns, apply/reverse functions |
| `20260807_settlement_dates.sql` | `settlements.sales_date` NOT NULL, dated commission periods and payout dates, the `settlement_payments_dated` CHECK |
| `20260808_delivery_rate_history.sql` | `fee_fils` split into `accrued_fee_fils` / `received_fee_fils`, `delivery_platform_rates`, `platform_rate_on`, rate snapshots on closing lines, `recompute_platform_commission` + reversal |
| `20260809_platform_fee_kinds.sql` | `settlement_payments.fee_kind` + backfill, `platform_invoices`, `invoice_id` |
| `20260810_settlement_allocations.sql` | `actual_fils` → `retired_fils` + the status CHECK, `settlement_allocations`, `fee_is_additional_to_accrual`, allocate / unallocate / delete functions, historical replay |
| `20260811_opening_balances.sql` | `account_opening_balances` (one per account), `record_opening_balance`, `delete_opening_balance`. **Seeds nothing.** |
| `20260812_owner_capital.sql` | `owner_capital_entries`, the capital-is-not-P&L CHECK, `record_owner_capital`, `classify_cash_movement_as_capital`, `delete_owner_capital`. **Classifies nothing historically.** |
| `20260813_bank_reconciliation.sql` | `cash_movements.cleared_on`, `bank_reconciliations`, `complete_bank_reconciliation`, `unclear_cash_movement`, `delete_bank_reconciliation`. **Posts nothing.** |
| `20260814_period_lock.sql` | `period_locks` (ordered on an identity column, not `created_at`), `current_lock_through`, `set_period_lock` / `clear_period_lock`, and seven table triggers |
| `20260815_net_sales_rename.sql` | `gross_sales_fils` → `net_sales_fils` + its constraint, recreates `update_daily_closing_with_effects` and the `daily_closings` period-lock trigger. **Renames only.** |

`20260625_seed_and_complimentary.sql` is **modified**, not new (commit `96ca3fd`,
to make the chain replayable from empty). It is idempotent and a no-op against a
database that already has it applied, but it is a change to an applied migration
and should be reviewed as one.

Until they are applied, the features that depend on them cannot work against
production: the PATCH route, the three-date expense form, the idempotency
columns, atomic transfers, the audited delete, an uncounted drawer, atomic EOD
approval, the dated balance check, the cost breakdown panel, atomic purchase
editing, cost restatement, dated settlement reports, rate history and the
commission correction, typed fee kinds with platform invoices, receipts
retiring accrued days, and opening balances.

Five of them **rename or retype a column** (`spent_on` → `recognised_on`,
`fee_fils` → `accrued_fee_fils`, `actual_fils` → `retired_fils`,
`gross_sales_fils` → `net_sales_fils`, `cash_counted_fils` made nullable)
and so must
be applied together with the application code that reads them; the rest are
additive and can land independently.

Per AGENTS.md, read the relevant guide under `node_modules/next/dist/docs/`
before touching routes or components — this Next.js version differs from
training data.

---

---

## Phase 10 — Remainder (B6) · COMPLETE

B6 is the P2/P3 list: reports and conveniences, not correctness defects. It is
worked through by value to a one-shop owner, not top to bottom, and some of it
is deliberately **not** built — see "Not building" at the end.

### First, a correction

This file's own next-step note said the Delivery "Report" tab "reads dead
legacy columns and shows Received 0.000 against lifetime Pending". **It did,
and it does not any more** — Phase 8 rewrote it to read the settlement ledger.
Verified today against production: 33 delivery payout rows totalling 801,823
fils (Beanz 344,773 · Talabat 286,936 · Keeta 170,114) are what the tab now
reports, and Jahez, which the audit found had never paid, correctly shows none.
The note was carried over from the roadmap's P3 list without re-checking it.

That is the second claim in this file corrected by re-measuring rather than
re-reading (the other being the `importsCount` check in B5-3b). Both were mine.

### B6-1 — from profit to cash

The audit turned on one question: the Profit report said one thing and the
Money page said another, and **both were right**. Without a statement joining
them the owner is left picking which number to believe, and the whole
remediation does not fix that by itself — it makes each side correct and leaves
the gap between them unexplained.

The November 2026 shape, read from production: revenue 1,002,050 fils of which
**only 39,500 was cash in the till**; expenses 600,000 recognised against
**865,000 actually paid**; stock 484,630 received against **289,955 paid for**;
746,756 of settlement payouts banked. Net change in money: **−368,699**.

The statement that falls out:

```
Net profit for the period                 −234.946
Sales counted but not yet in the bank      −35.794
Stock paid for vs stock used up           +167.041
Bills charged vs bills paid               −265.000
Your own money in and out                   +0.000
Other money movements                       +0.000
Change in money you hold                  −368.699
   held at the start 79.863 → at the end −288.836 BHD
```

#### It closes by construction, and that is the design

Each line is `what cash did − what profit said` for one category, and the
categories partition both sides:

```
netProfit = R − C − E − F − L + O
Δcash     = S + K + X + Cap + Oth

sales = S − (R − F)   stock = K + C + L   expenses = X + E
capital = Cap         other = Oth − O

netProfit + Σlines = S + K + X + Cap + Oth = Δcash
```

So the residual is zero **whenever the cash partition is exhaustive**, which
makes a non-zero residual a finding rather than rounding noise: it means the
opening and closing balances disagree with the movements between them. It is
shown in an amber notice, never absorbed. Opening and closing come from
`getBalanceAsOf`, deliberately not from summing the period's own movements, so
the two really are independent and the check has something to catch.

A source type the bridge does not have a line for still lands in "Other" — the
total stays right — but it is **named** underneath, because money moving for a
reason the statement cannot describe should not pass in silence. Untagged
movements (anything predating B2-3) are expected and are not named.

An identity test asserts the whole construction over arbitrary figures: if a
line is ever added, removed or mis-signed, it fails whatever the numbers are.

#### Files

- **New:** `src/lib/calculations/cash-bridge.ts` + test,
  `src/services/cash-bridge.ts` + test,
  `src/features/profit/cash-bridge-view.tsx`.
- **Modified:** `src/repositories/cash-movements.ts`
  (`listCashMovementsBetween`), `src/app/(owner)/owner/profit/page.tsx`,
  `src/features/profit/profit-report-view.tsx`.
- **Migrations:** none.

It sits at the foot of the **Profit** page, not under Money: profit is where
the confusing figure is, and the answer to "but the bank says otherwise"
belongs beside it rather than in a section the owner would have to know to go
looking for. The page computes the profit report once and hands it to
`getCashBridge`, so the most expensive read in the application does not run
twice.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **645 tests in 62 files pass** (16 new) · `next build` compiles 91 pages ·
  rendered and read at 900px with no console errors.
- The November reconciliation above is a test fixture, every figure of it read
  from production today.

### B6-2 — what each channel is actually worth

A 2.031 BHD cappuccino is not the same sale through four doors, and the audit
found Talabat retaining up to 62.37% of gross on some days while Keeta and
Beanz were seeded at 0% so their early sales booked no commission at all. The
owner's priority #4 was delivery accounting; this is the decision that
accounting is for.

November 2026 on live data, with the platforms' own accrued commission and
the shop's COGS rate of 32.78%:

| Channel | Orders | Sales | Avg order | Their cut | Left per order |
|---|---:|---:|---:|---:|---:|
| Card | 280 | 559.820 | 1.999 | — | **1.344** |
| Talabat | 75 | 238.300 | 3.177 | 81.373 (34.1%) | 1.051 |
| Beanz | 35 | 72.000 | 2.057 | 7.200 (10.0%) | 1.177 |
| BenefitPay | 66 | 69.670 | 1.056 | — | 0.710 |
| Cash | 26 | 39.500 | 1.519 | — | 1.021 |
| Keeta | 7 | 20.760 | 2.966 | 5.190 (25.0%) | 1.252 |
| Jahez | 1 | 2.000 | 2.000 | 0.800 (40.0%) | 0.544 |

The finding the table makes obvious: **a Talabat order is 59% bigger than a
card order and worth 22% less.** Nothing in the shop's reporting said so
before.

**Two figures in the first version of this section were wrong** — Talabat's
0.822 and "worth 39% less" — because I read them off a preview whose fixture
carried a 25,000-fil Talabat subscription I had invented to exercise the
recorded-fee path, and then did not recompute against the real data. The table
above is computed from production: accruals of 81,373 / 7,200 / 5,190 / 800
and a COGS rate of 328,504 ÷ 1,002,050. Corrected in commit `B6-2 figures`.

**The card row reads 0% today and will not stay that way.** A 17,800-fil card
commission for November and a 180,000-fil Talabat invoice covering
2026-08-01 → 2026-12-01 are both recorded, but `feeReachesPl` returns false for
a fee with no `fee_kind`, and `fee_kind` arrives with pending migration
`20260809`, which backfills it. Once those migrations are applied the card row
gains its 17,800 and Talabat gains November's apportioned share of the invoice
(30 of 123 days ≈ 43,902), putting its real cut nearer 52%. The code is right
either way — it reads whatever the P&L deducted — but the table above is
today's data, not tomorrow's.

#### Average order size is load-bearing, not decoration

The first version of the table left it out, and the table misled: BenefitPay
shows no fee at all yet leaves 0.710 per order, less than Beanz at 10%
commission. A reader would conclude the BenefitPay rail is expensive. It is
not — BenefitPay tickets are 1.056, half a card ticket. The column was added
because without it the page answers the question wrongly.

#### Cost per channel is an estimate and says so

The POS Sales By Item file gives the day's item quantities, **not a split by
channel**, so true per-channel cost of sales is not derivable from what the
shop records. Each channel is charged the shop's own COGS rate (32.8% in
November) instead, which is fair because the menu and the recipes are the same
whichever door an order comes through. It is labelled an estimate on the page
and is never fed back into the Profit report.

#### One answer about fees, not two (requirement 7)

The table is a **pure transformation of the Profit report** —
`channelProfitFromReport` — not a second set of reads. `profit.ts` now exposes
`fees.accruedByPlatform` and `fees.recordedFeeShares`: the same accruals and
the same already-filtered, already-apportioned recorded fees the P&L deducted,
kept per platform. Any second filtering would be a second chance to disagree.
Three tests assert the agreement against the full profit fixture: per-channel
fees sum to `fees.totalFils`, gross sums to `revenue.netSalesFils`, and orders
sum to `revenue.totalOrders` with no aggregate delivery row double-counting the
platforms.

A platform charged in a period it made no sales in keeps its row (a
subscription on a paused platform), and a delivery fee naming no platform gets
its own line rather than being spread or dropped — in both cases because the
alternative is a fee total that stops matching the P&L.

#### A rounding decision worth recording

`contributionPerOrderFils` is the period's contribution divided by its orders,
**not** the difference of two already-rounded per-order figures. On the live
Talabat numbers those differ by a fil (812 against 813): the first is the true
rate, the second accumulates each column's rounding. The table therefore shows
no cost-per-order column, so nothing on screen appears not to subtract.

#### Files

- **New:** `src/lib/calculations/channel-profit.ts` + test,
  `src/features/profit/channel-profit-view.tsx`.
- **Modified:** `src/services/profit.ts` (the two fee breakdowns),
  `src/types/reports.ts`, `src/features/profit/profit-report-view.tsx`,
  `src/services/profit.test.ts`.
- **Migrations:** none.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **658 tests in 63 files pass** (13 new) · `next build` compiles 91 pages ·
  rendered at 1000px with no console errors.
- Every figure in the table above was read from production today.

### B6-3 — Month by month · DONE

The audit's blunt finding was a **44% slide**: July 2026 took 1,794.313 BHD,
November 1,002.050, while fixed costs sat near 705 a month. Nothing in the shop
showed it. Every page in Rush OS answers for one period at a time, so a decline
that steep could run for five months without appearing anywhere — and did.

`/owner/profit/trend`, linked from the Profit page beside the period picker.
Six months by default, 3 / 6 / 12 selectable, capped at twelve.

#### The figures it reports today (read from production, 2026-12-06)

| Month | Revenue | vs prev | Per day | Needed | Net profit |
|---|---:|---:|---:|---:|---:|
| Jul 2026 | 1,794.313 | — | 57.881 | 1,456.028 | **+209.728** |
| Aug 2026 | 1,428.630 | −20.4% | 46.085 | 1,256.952 | **+110.341** |
| Sep 2026 | 1,159.269 | −18.9% | 38.642 | 1,354.816 | −126.437 |
| Oct 2026 | 1,009.230 | −12.9% | 32.556 | 1,126.623 | −75.419 |
| Nov 2026 | 1,002.050 | −0.7% | 33.402 | 1,260.806 | −149.509 |
| Dec 2026 | 140.970 | — | 35.243 | 719.274 | −370.821 |

Two things in that table are not in any other report:

- **Revenue per trading day stopped falling in October.** 57.881 → 32.556 is
  the real decline; 32.556 → 33.402 → 35.243 is three months flat to slightly
  up. The monthly column says December is down 85.9%, which is four days of a
  month against thirty of the one before — a calendar, not a business.
- **November's break-even rose while its revenue did not.** 1,126.623 in
  October against 1,260.806 in November on almost identical revenue, because
  November's contribution margin fell from 64.3% to 57.8% (128.492 of count
  shrinkage and the heaviest delivery month, 94.563 of commission).

#### Break-even is derived, and it took two attempts to derive it honestly

There is no "fixed costs" setting to keep up to date and no list of which
expense categories count as fixed. Each month's break-even comes from its own
numbers.

The first version divided **expenses alone** by the contribution margin. On
real data the column then contradicted the column beside it: September showed
1,159.269 of revenue against 1,074.112 "needed" — comfortably above — on a row
whose own net profit read **−126.437**. The 171.771 bank write-off and 9.727 of
shrinkage were in the profit and in no expense line.

The fix takes the costs to cover **out of the profit** rather than re-summing
them:

```
contribution   = revenue − COGS − fees
costs to cover = contribution − net profit
break-even     = costs to cover × revenue / contribution
```

That is exact, needs no list of which lines count, and holds the two columns in
agreement by construction — revenue at or above break-even if and only if
profit is at or above zero. A line added to the P&L later is picked up with no
change here. Proved able to fail: restoring the expenses-only divisor fails two
tests, reporting 1,074,112 where 1,354,816 is right.

The earlier precision note still stands and still has its own guard — break-even
is computed from the fils, never from `contributionMarginBps`, because dividing
by a rate already rounded to basis points puts 1,400,000 out by 93 fils.

#### A month still running is marked, not compared

`partial` is set by the service (`periods[i].toInclusive > endingOn`), and it
changes three things on the page: the row says "4 days so far", its
month-on-month change is suppressed rather than shown as −85.9%, and the
headline change across the period is measured **between whole months only** —
"Revenue fell 44.1% between Jul 2026 and Nov 2026", the audit's own finding,
instead of the −92.1% that measuring four days of December against a whole July
produces. Every figure for the part-month is still reported; what is withheld
is the comparison that would be false.

#### Found only by rendering it

Three defects survived green tests and were caught by screenshotting the page
with real figures:

1. The September contradiction above — visible the moment real months with real
   write-offs were in the table, invisible in fixtures where profit was a
   derived constant.
2. **"2 of 6 monthsmade a profit"** — the leading space of a JSX text node that
   follows an expression was dropped in the build. Same class as the
   coverage-warning grammar bug: a sentence stitched from fragments across
   lines. Rewritten as whole template strings, which cannot lose a space.
3. **"Revenue fell −44.1%"** — a double negative. `pctChange` is signed for a
   column where the sign is the only thing carrying direction; `pctSize` is
   unsigned for a sentence that already says "fell" or "rose".

#### Two display decisions

- **Two scales, never one.** Revenue near 1,794.313 and a net loss near 370.821
  are different measures of different size. The revenue bar is a magnitude bar
  in one hue scaled to its own column; the profit bar diverges green/red about
  a neutral centre, scaled to its own. One shared axis would flatten the profit
  column to nothing and imply a comparison that does not exist.
- **The two bar columns are hidden below `sm`.** They carry no readable value,
  and on a 390px screen they were the only columns consuming width without a
  number in them. The table still scrolls horizontally on a phone, which is
  what all twenty-three tables in this app do; no number is hidden.

#### Files

- **New:** `src/lib/calculations/trend.ts` + test (18),
  `src/services/trend.ts` + test (9),
  `src/features/profit/trend-view.tsx`,
  `src/app/(owner)/owner/profit/trend/page.tsx`.
- **Modified:** `src/app/(owner)/owner/profit/page.tsx` (the link).
- **Migrations:** none.

#### One deliberate cost

`getTrend` runs **a full `getProfitReport` per month**, in parallel, rather
than one query grouped by month. The report is not a sum of columns — it reads
the usage ledger for COGS, apportions recorded fees across the days they cover,
nets restatements and keeps complimentary cost inside COGS — and a second
implementation written to run in one pass is a second implementation that can
disagree. A trend whose months do not match the page they link to is worse than
no trend. The twelve-month cap exists so the cost stays bounded; a test asserts
the agreement against `getProfitReport` on the same fixture.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **685 tests in 65 files pass** (27 new) · `next build` compiles · rendered
  at 1180px and 390px with no console errors.
- Every figure in the table above was read from production today, read-only.

### B6-4 — Money sitting on the shelf · DONE

Inventory Insights has always answered one end of the question — what runs out
next. This is the other end, and for a shop losing 149.509 BHD a month it is
the more expensive one.

Read from production on 2026-12-06: **13 items hold 665.191 BHD of stock that
will not be used in the window it was bought for, 493.480 of it more than the
shop can get through.** One ingredient is half of that.

| Item | On hand | Will last | Too much by |
|---|---:|---:|---:|
| WhiteChoclate Powder | 28 bag | about 1 year 5 months | **253.223** |
| CookieTray | 600 pc | over 2 years | 51.753 |
| 14oz Cold Cups | 1,043 pc | about 5 months | 27.007 |
| 16oz ColdCups | 342 pc | over 2 years | 24.948 |
| 12oz HotCup | 1,075 pc | about 4 months | 24.010 |
| …five more | | | 54.659 |
| **Not moving at all** | | | |
| summer box | 8 pc | in **no** recipe | 24.000 |
| 12oz Black Lid | 1,021 pc | in 1 recipe | 15.315 |
| 8oz Flat Lids | 1,757 pc | in 1 recipe | 9.315 |
| Paper Roll (5pc) | 25 pc | in 1 recipe | 9.250 |

The recipe count is the useful column in the second table and it is reported,
never interpreted. "summer box" is in no recipe, so no amount of selling will
ever move it. The three lids are each on exactly **one** product while the
cups they close are on ten, twenty-four and thirty-six — which is the
packaging-under-recording finding of B3-1 seen from the other end, and a
mapping gap rather than dead stock. The code does not decide which; the owner
can see it in one glance.

#### Cover, not age

There is no received-date on stock once it lands — `landStock` adds to a
weighted average and keeps no lots — so "how old is this stock" cannot be
answered and is not attempted. What can be answered exactly is how long it
lasts at the rate it is going:

```
cover days = stock on hand / consumption per day
target     = max(90, supplier lead time + safety days + 30)
excess     = the value above target × rate, apportioned by quantity
```

Where an item has a slow supplier or a deliberate buffer the target rises with
it, so a long lead time is never reported as overstock. The excess is a slice
of the item's own `stock_value_fils`, apportioned by quantity and clamped to
it — never a new figure, and never more than the stock it came from.

#### Three decisions the live data forced

- **The 5.000 BHD floor applies to the money each line is about**, not to the
  item's stock value. Applied to the value it let through 8oz HotCup — worth
  37.030 and over its target by **3.850**. True, and noise on a page whose
  whole point is where the money is. Moving the floor onto the excess drops
  two barely-over cups and keeps the four cheap idle items out of the other
  list with the same rule.
- **The 30-day rate, never the 7-day one.** A week is the right window for "am
  I about to run out" and the wrong one for "do I have too much": with four
  trading days in the current part-month a 7-day rate would read as a collapse
  in demand and flag half the shelf.
- **Cover is capped at "over 2 years" in the label.** 891 cups against seven
  used in a month is arithmetically ten and a half years; printed, it reads as
  a joke and invites doubt about the rest of the table. The cap keeps the fact
  and drops precision the denominator cannot support.

#### Only half of it is an alert, deliberately

The roadmap lists "slow-moving and overstock alerts". What shipped is one
aggregate alert for the **not moving** half only, and the full picture on
Inventory Insights. Two reasons, both worth recording as a deviation:

1. **Overstock is a standing balance, not something to act on today.** The
   alerts page is pending reviews, negative stock, expiring lots, low stock —
   conditions that clear. Fifteen overstock lines that never clear would train
   the owner to stop reading the page.
2. **The not-moving half costs no extra reads.** `getOwnerAlerts` already
   fetches every item and the 30-day usage report, and an item absent from
   `usage.items` (or present only through a count overage) has sold nothing
   and wasted nothing. Overstock proper needs a per-item consumption rate,
   which neither read carries; a third read of the usage ledger to answer a
   question the first read can answer is a third chance for them to disagree.

The selection is `idleStockOf` in the calculation layer, not a filter inside
the service, so it is tested directly.

#### Two defects found while building it, both fixed here

- **Expiry alerts were generated and never rendered.** `getOwnerAlerts` has
  always pushed `expiring` / `expired` alerts, and `/owner/alerts` filtered
  for four types that do not include them: they counted towards "N alerts need
  attention" and then appeared nowhere. **Ten lots are inside the window
  today** (102 purchase lots carry an expiry date), so the page has been
  under-reporting itself by that much. Added an Expiring section.
- **The expiry window ran on UTC.** `todayIso()` in `alerts.ts` was
  `new Date().toISOString()`, three hours behind the shop: between midnight
  and 03:00 Bahrain time it names yesterday, and an item expiring today read
  as expiring tomorrow. Now `todayInBahrain()`, with `addDays` for the grace
  and warning bounds. Same bug class as the form defaults fixed in B2-5.

#### A metric card was dropped, not added

The Insights header holds four cards on a 2×2 / 1×4 grid. "Stock not moving"
in BHD replaced "Items tracked" — a count the item list and the full table on
the same page both already give, against the single most actionable figure on
the page.

#### Files

- **New:** `src/lib/calculations/stock-cover.ts` + test (15),
  `src/features/inventory/tied-up-panel.tsx`,
  `src/services/tied-up-stock.test.ts` (3).
- **Modified:** `src/services/inventory-insights.ts` (the `tiedUp` block),
  `src/features/inventory/insights-view.tsx` (panel + metric card),
  `src/services/alerts.ts` (the alert, the UTC fix),
  `src/app/(owner)/owner/alerts/page.tsx` (two new sections).
- **Migrations:** none.

#### What it deliberately does not do

**It is not a shelf-life check.** Expiry has its own alerts, driven by the real
`expiry_date` on purchase lots. Oat Milk at six months of cover is a spoilage
problem and an overstock one, and the two are reported by the two features
that own them; folding them together would hide both. **Nothing is suggested
for disposal and no value is written off** — every line links to the item and
the decision is the owner's.

#### Verification

- `npm run typecheck` clean · `npm run lint` 0 errors (3 pre-existing warnings)
  · **703 tests in 67 files pass** (18 new) · `next build` compiles · rendered
  at 1180px with no console errors.
- The panel's two totals were computed independently in SQL against production
  before the code existed and again from the rendered page: 665,191 and
  493,480 fils both times. One unit test pins the live WhiteChoclate figures
  (506 days of cover, 253,223 of excess) so a change to the arithmetic has to
  explain itself against a real item.

### B6-5 — What is deliberately not being built · DONE

The B6 list closes here rather than trailing off. Every P2/P3 item the roadmap
named has a verdict below, and where a verdict is "cannot", the reason was
re-measured against production today rather than carried forward from the
roadmap's own prose.

#### Built, and where

| Roadmap item | Where it landed |
|---|---|
| Profit-to-cash reconciliation | B6-1, the cash bridge on the Profit page |
| Cash flow statement | B6-1, plus the existing Money → Cash Flow |
| Channel and platform profitability | B6-2 |
| Month and year comparisons | B6-3, `/owner/profit/trend` |
| Slow-moving and overstock alerts | B6-4 |
| Inventory turnover | B6-4, as days of cover per item |
| Automated reconciliation checks | B5-2c bank reconciliation, Money → Adjust Balances, and the cash bridge's residual |
| Delivery "Report" tab | Phase 8 — the roadmap's P3 entry was already out of date |

**Inventory turnover is deliberately reported as days of cover, not a ratio.**
The shop holds 1,001.148 BHD of stock against 311.858 of 30-day COGS — 3.2
months on hand, a turnover near 3.7× a year. That single number is an
abstraction a café owner cannot act on. "28 bags of white chocolate powder
will last about a year and five months, and 253.223 BHD of it is more than
you can use" is the same arithmetic pointed at a decision. Two thirds of the
shop's entire stock value sits in the thirteen items B6-4 lists.

**Year-on-year comparison is not built because there is no prior year.** The
first closing is 2026-07-01. The trend takes up to twelve months and will
show a second year when one exists; nothing needs changing then.

#### Not built, with the reason

- **Full balance sheet.** The pieces exist — two cash accounts, stock value,
  payables, owner capital — and assembling them into a statement would need
  fixed assets, accumulated depreciation and an equity roll-forward that the
  shop records nowhere. A balance sheet with an invented equity line is worse
  than none, and the owner's real question ("what do I have, what do I owe")
  is answered by Money → Overview and Money → Money Out already.
- **Budget vs actual.** There is no budget. Building the comparison would mean
  building budget entry first, and on a five-month-old shop whose revenue has
  moved 44% a budget set from this history would be a guess compared against
  itself. The trend's break-even line answers the same question from the
  shop's own numbers, with nothing to maintain.
- **Exports.** Deferred, not refused: the figures that matter are now correct,
  and an export of wrong numbers was the thing worth avoiding. Worth building
  when an accountant actually asks for a file, because the format they want
  decides the work.
- **Document attachments.** Storage, upload limits, retention and a permission
  model for a feature whose only use so far is "keep the supplier invoice".
  Not worth it against the rest of this list for a one-shop owner.
- **Discount profitability — cannot be derived from what is recorded.**
  Verified today: 903.071 BHD of discounts across all 157 approved days, held
  as **one `discount_fils` total per day** on `daily_closings`.
  `pos_sales_rows` carries `qty_sold` and `amount_fils` per item and **no
  discount column at all**, so there is no per-product or per-reason split to
  report. Any breakdown would be apportionment presented as measurement. The
  day total is already surfaced on the Profit page, labelled as sitting inside
  net sales.
- **Supplier price history — blocked by coverage, and the fix is data entry.**
  Verified today: **27 of 105 live purchases carry a `supplier_id`**, across 8
  suppliers. A price-per-supplier-over-time chart on 26% coverage would show
  gaps that read as "this supplier stopped selling it" when they mean "nobody
  filled the field". The per-item cost history built in B3-3 already shows
  every purchase's converted cost per base unit with the average before and
  after, which is the part of the question that can be answered honestly from
  the data. Making supplier mandatory on new purchases would unblock the rest
  — a one-line validator change, left for the owner to decide because it makes
  the worker's form stricter.
- **Recipe-cost history over time.** The inputs exist (`inventory_cost_history`
  per item, recipe lines per product), so a product's cost on a past date is
  derivable. Not built because no page asks the question yet, and B3-2's
  restatement already answers the version that affects money: what a past
  period's COGS would have been at a corrected cost.

## Next step

**Every software phase the owner approved is now complete.** Phases 1-4 and
6-10 are built, tested and pushed; Phase 5 (Part A historical corrections) is
the only one outstanding and is deliberately skipped, pending the owner's
separate explicit approval.

There is no further software work queued. What remains is the owner's to
decide, and it is the list under "Outstanding before production" below —
migrations first, then integration testing, then deployment. **Phase 5 runs
after those**, so the historical corrections are made with the software that
records them properly.

One small thing only the owner can decide: making `supplier_id` **required**
on new purchases. A one-line validator change; it makes the worker's form
stricter, and it is the only thing standing between the shop and supplier
price history (B6-5).

**Phase 5 (Part A historical corrections) stays skipped** pending separate
explicit approval. Its three A1 corrections, the A2 per-day cash-count review,
the A3 re-categorisation and the A4 investigations are all still outstanding,
and the software they need is now built: expense editing with method
correction (B2-1), the audited edit trail (B2-4), one category vocabulary
(B5-3a), typed owner capital (B5-2b), bank reconciliation (B5-2c) and the
period lock (B5-2d).

### Outstanding before production, in order

1. **The owner approves the twenty pending migrations** (table above). Five
   rename or retype a column and must land with the code that reads them.
2. **Full Supabase integration testing.** The isolated cluster gives real DDL,
   constraints, triggers, RLS and transactions, but it is plain Postgres 16: no
   PostgREST (so the 1,000-row cap is not reproduced), no Auth/JWT, no Storage,
   Realtime or Edge Functions, and no end-to-end run of the application.
   Everything built since phase 1 needs one pass against a real Supabase stack
   before deployment.
3. **Deployment**, which needs separate explicit approval of its own.

---

## Pre-deployment review — 2026-12-06

A full review of the implementation against the approved roadmap is in
**`docs/audit/PRE-DEPLOYMENT-REVIEW.md`**: a status for every approved
requirement, every deviation with its reason, the financial / atomicity /
security / permission / double-counting review, the twenty migrations examined
for compatibility, data preservation, backfill correctness and rollback safety,
the final build result, a step-by-step integration-testing, backup, migration
and deployment plan, which historical errors the software fixes by itself and
which need a data operation, how to find and reconcile the missing payouts and
platform charges, and the remaining limitations and risks.

Three findings from it belong in this file, because they change what happens next:

1. **A maintenance window is mandatory.** Four columns are renamed, so a rename
   breaks whichever side is behind — and in one case new code against an
   unmigrated database *succeeds and is wrong*: `feeReachesPl` returns false on a
   null `fee_kind`, so 167,666 fils of card and BenefitPay fees would silently
   leave the P&L. Migrate and deploy inside one window.
2. **The 177 historical payouts are never allocated.**
   `allocate_settlement_payment` is called only from `recordPayout` /
   `recordCommission`, there is no route or service that allocates an existing
   payment, and `20260810` ships no backfill — deliberately, because allocating
   history is a Part A data correction, not a migration. Receivables therefore
   stay at roughly 5,520.729 against a true 935.329 until a one-off FIFO
   allocation pass is approved and run.
3. **One security defect was found and fixed during the review.**
   `covering_restatement` was `SECURITY DEFINER` with `SET search_path = public`
   and no `pg_temp`. Postgres searches the temporary schema **first** unless it
   is named, so any authenticated user could have created a temp table called
   `cost_restatements` and had a definer-rights function read it. `pg_temp` is
   now named **last**, where it can shadow nothing.

A correction to an earlier claim in this file: B6-2 said that after `20260809`
"Talabat's real cut rises to nearer 52%". It does not. The 180,000-fil Talabat
row is labelled "Commission", so the backfill types it `order_commission`, which
by design does not reach the P&L — the migration preserves today's delivery
figure exactly and makes the correction *possible*. Re-typing that row as
`subscription` is an owner action, and only then does the money reduce profit.
What `20260809` does change on day one is card and BenefitPay: 167,666 fils of
processing fees that reached nothing now reach the P&L.

Verification at review time: typecheck clean, lint 0 errors / 3 pre-existing
warnings, **703 tests in 67 files**, **186 SQL cases in 16 files** green after a
full `scripts/dev-db.sh reset` replayed all 57 migrations from an empty cluster,
and `next build` ✓ compiled successfully with 92 pages generated.

No production migration was applied, no production record was modified, nothing
was merged and nothing was deployed.

---

## Staging rehearsal — 2026-12-06

Owner instructions: **`docs/audit/STAGING-SETUP.md`**. Tooling:
`scripts/staging.sh` (`rehearse | migrate | verify | allocate-preview |
corrections | backup-restore | cap-check`), `supabase/staging-seed.sql`,
`supabase/staging-verify.sql`, `supabase/staging-corrections-preview.sql`,
`scripts/staging-cap-check.mjs`.

### A privilege escalation was found and fixed (`20260817`)

`is_owner()` and `is_pos_manager()` — the functions every RLS policy is written
in terms of — were `SECURITY DEFINER` with `search_path = public` and read
`profiles` unqualified. Postgres searches the temporary schema first unless
`pg_temp` is named, so a temp table called `profiles` made any caller the owner.
Demonstrated on the seeded database as a worker: nothing visible, three
statements, then every settlement, expense and cash movement. Not reachable
through PostgREST, which runs no DDL, but reachable by anything that can run SQL
as `authenticated`. Fixed by naming `pg_temp` last, with the exploit kept as a
regression test and a guard that fails any future definer function written the
unsafe way. Two older functions (`handle_new_user`, `promote_first_user`) were
written the same way — `search_path = public`, which omits `pg_temp` — and are
fixed in the same migration. All four unsafe ones named a search path; naming
one that leaves out `pg_temp` is the trap, because it reads like locking the
path down.

The earlier review said two `SECURITY DEFINER` functions exist. There are six —
the security pass had been scoped to the migrations this remediation added.

### Two more review claims corrected

- "284 delivery lines get rate snapshots": they get the accrued **fee**
  backfilled, while `commission_bps` stays NULL on history, because the
  platform's rate at the time was never recorded and a line's single fee figure
  cannot be split back into a percentage and a per-order fee without inventing
  one of them.
- SQL case count: 214 cases in 19 files, not 186 in 16.

### Rehearsal result

Seeded at production's shape and at the schema production actually has, then
migrated:

- 23 migrations apply cleanly.
- `20260810`'s allocation backfill replayed **183 receipts, 0 fils unplaced**.
- **33 verification checks pass**, including the four renames (present under the
  new name, absent under the old), the `fee_kind` mapping against production's
  real labels, the fee line **unchanged both ways**, one bank movement per
  payout with none duplicated, `expense_edits` refusing both an update and a
  delete, and the four new grant checks.
- Backup restores with no errors, all 13 tables matching.
- 214 SQL cases in 19 files; 703 tests in 67 files; typecheck clean;
  `next build` green at 92 pages. The build needs
  `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` set — the env
  validator refuses to build without them, which is correct behaviour and not a
  defect.

### A second, more serious one: the worker views (`20260818`)

The four `*_worker` views exist so a worker can read operational rows with no
cost column, and the column lists are right. Each is `security_invoker = false`
on purpose, so it reads past the owner-only RLS on its base table — which means
the GRANT is the only control left on it.

Every migration that created one ended with `GRANT SELECT ... TO authenticated`,
which is the correct intent. But Supabase ships
`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,
authenticated, service_role`, so the view already held the full
INSERT/SELECT/UPDATE/DELETE set for both roles by the time that line ran. A
GRANT adds; it does not subtract.

Verified in production's catalog, read-only: all four views are
`security_invoker = false` and `anon` holds SELECT, UPDATE and DELETE on each.
So an unauthenticated caller — the publishable key is in every browser bundle by
design — can read them, and can **write through them with RLS bypassed**,
because an auto-updatable view with `security_invoker = false` executes the
write as its owner. On the rehearsal database, as `anon`, inside a rolled-back
transaction: `UPDATE inventory_items_worker SET stock_base_qty = 0` reported
`UPDATE 69`.

No money is exposed. The stock ledger is writable by the public.

Fixed by revoking the lot and granting back `SELECT` to `authenticated` — every
call site in `src/repositories/` is a `.select()`. `security_invoker` is left
`false` deliberately: turning it on makes the views respect RLS and return
nothing to a worker, and giving the rows back would need a base-table worker
policy, which is the cost exposure the views exist to prevent.

13 SQL cases, proved to fail against the old grants:
`anon reads none of the worker views (leaked: …all four)` and
`no write through a worker view (anon could UPDATE; anon could DELETE;
authenticated could UPDATE; authenticated could DELETE)`. Plus a guard in the
migration against the next view inheriting the same hole, four checks in the
staging verification, and `scripts/staging.sh anon-probe` —
`scripts/staging-anon-probe.mjs` — which runs the read and the rejected write
over real PostgREST, the layer the local harness cannot reach.

### The pending count is 23, not 20

The twenty approved are unchanged (`20260727`–`20260815`). `20260816`
(previewable allocation pass), `20260817` and `20260818` were added by the
review and the rehearsal. None changes a financial figure.

### Still outstanding, and it needs the owner

A staging Supabase project. The 1,000-row PostgREST cap, real JWT
authentication, an end-to-end run of the app and Postgres 17.6 cannot be tested
on the local plain-Postgres cluster. Steps are in `STAGING-SETUP.md`; no
service-role key or management token is required or will be requested.

### Exact next step

Wait for the staging project's connection string and anon key, then
`scripts/staging.sh migrate && verify && cap-check`, create the three logins and
hand over a preview URL. Phase 5 (Part A historical corrections) and the Talabat
split stay skipped pending separate explicit approval.

---

# DEPLOYED TO PRODUCTION — 2026-12-08

All 23 pending migrations applied, the application deployed, and the figures
verified against live production. The owner approved each step.

## How the migrations were applied

The deployment host has psql 17.12 but not the Supabase CLI, so
`supabase db push` was not available. `scripts/build-deploy-bundle.sh`
concatenated the 23 migrations into `supabase/deploy/apply-pending.sql` as a
single transaction. Every one of them was first checked for DDL that cannot run
inside a transaction (`CONCURRENTLY`, `VACUUM`, `REINDEX`,
`ALTER TYPE ... ADD VALUE`, `CREATE/ALTER DATABASE`, `ALTER SYSTEM`) — none use
any. A naive grep also flagged two `END;` lines, both false positives: a `CASE`
expression in `20260809` and a plpgsql block inside a dollar-quoted body in
`20260816`.

Rehearsed against a restore of the real backup before the window:

| Test | Result |
|---|---|
| Bundle applies to real production data | 0 errors, 23/23 |
| `staging-verify.sql` afterwards | 33/33 pass |
| Second run of the bundle | refused; nothing changed |
| Failure injected after migration 16 | database identical to its pre-run snapshot |

The last row is the one that mattered: the pre-flight guard, the single
transaction and the recorded `schema_migrations` rows together mean a failure
part-way through could not leave the schema stranded between two states.

## Deployment

`main` was fast-forwarded to `05445b7`, byte-identical to the tested branch
(41 commits, 0 divergent). There is no `vercel.json`, so the push to `main` is
the deploy. Vercel reported the Production deployment `success`.

## Verified on live production, read-only

Recomputed in SQL, independently of the application (requirement 6):

| Line | Live | Audited benchmark |
|---|---:|---:|
| Revenue | 4,697,219 | 4,697,219 |
| COGS | 1,480,274 | 1,480,274 |
| Expenses | 3,310,280 | 3,310,280 |
| Delivery fees | 269,380 | 269,380 |
| Other fees | 90,871 | 90,871 |
| Losses | 121,779 | 121,779 |
| Other P&L | −174,099 | −174,099 |
| **Net profit** | **−749,464** | **−749,464** |

Every line agrees to the fil. Supporting figures: 60 migrations recorded, last
`20260818`; all 28 pre-existing tables at their exact pre-migration row counts
(19,251 rows, 0 differences); 551 allocation rows; 376 days fully retired;
settlements outstanding 912,269 fils (card 379,324 / delivery 313,265 /
BenefitPay 219,680), down from 5,520,729; bank −247,407; register −35,629; no
`SECURITY DEFINER` function missing `pg_temp`.

The 1,000-row cap, measured on live data: the capped read returns **0** COGS for
1 Aug – 3 Dec against a true 1,480,274, over 8,567 ledger rows in the window.

### Two reconciliations worth recording

**The unplaced-receipt figure has two correct values.** `20260810` reported
76,726 fils unplaced; section 6 of `post-migration-figures.sql` reports 67,029.
Both are right over different sets: the migration replays
`kind = 'payout' OR fee_is_additional_to_accrual(...)`, which is 183 rows — 177
payouts (67,029 unplaced) plus 6 processing-fee rows (9,697). 67,029 + 9,697 =
76,726.

**`.backup/production-manifest.txt` had a wrong footer total.** It said 18,749;
its own per-table lines sum to 19,251, and that figure was quoted to the owner
during backup verification. The per-table comparison — which is what the backup
check actually ran on — was correct: re-reading the dump with
`scripts/dump-row-counts.awk` gives 19,251 rows across 28 tables, agreeing with
production on every table. Only the sum was wrong; the backup is complete and
the footer is corrected.

### Exact next step

Owner click-through of the live app as owner and as worker (no credentials are
held here, and none will be requested). Then Part A historical corrections, one
at a time, each on the owner's explicit approval. Correction 1 is ready: the
duplicate bank credit of 39,997 fils on 2026-07-01 — `cash_movements`
`248e05d6`, `source_type = 'settlement'`, which the allocation ledger now shows
corresponds to nothing, while the payout half (`1d29616b`, payment `6c098d53`)
is allocated against settlement `d18eb4ec` alongside payment `8aa68a0b`
(39,997 + 2,703 = 42,700 expected). Note `removeCashMovement` correctly refuses
to delete a source-linked movement, so this correction cannot be made through
the Cash Log and must be an explicit, audited change.
