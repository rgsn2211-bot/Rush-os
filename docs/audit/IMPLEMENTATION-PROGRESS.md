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
| 2 | Payment-method safety (B2-2, B2-3) | Not started — **next** |
| 3 | Expense correctness (B2-1, B2-4, B2-5) | Not started |
| 4 | Cash counting (B2-6) | Not started |
| 5 | Historical data corrections (Part A) | **Deferred** — needs separate owner approval |
| 6 | Costing foundations (B3-4, B3-3) | Not started |
| 7 | Cost restatement (B3-2) | Not started |
| 8 | Delivery platform accounting (B4) | Not started |
| 9 | Liabilities & reporting (B5) | Not started |
| 10 | Remainder (B6) | Not started |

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

## Next step

Begin **Phase 2 — payment-method safety**:

- **B2-2** — remove the `"Cash"` default in `src/features/money/expense-form.tsx:30`;
  name the target account in each option; show current → projected balance for
  that account; require explicit confirmation when a debit would overdraw the
  register. Apply the same to the purchase-payment, recurring-payment and
  cash-out forms. Leave `expenseMethodToAccount` (`src/services/money.ts:81-83`)
  alone — the routing is correct; the default was the defect.
- **B2-3** — make `removeCashMovement` (`src/services/money.ts:277-282`) refuse
  to delete a movement carrying a `source_type`; tag both legs of a
  register→bank transfer so one cannot be orphaned.
- **B0** — wrap the transfer pair so its two legs cannot half-apply.

Per AGENTS.md, read the relevant guide under `node_modules/next/dist/docs/`
before touching routes or components — this Next.js version differs from
training data.
