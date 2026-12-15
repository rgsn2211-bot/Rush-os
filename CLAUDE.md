@AGENTS.md

# Rush OS — project guide for Claude Code

Rush OS is the internal operating system for **Rush**, a small specialty coffee
shop (car pickup + delivery-app orders). It is **not** a customer ordering app.
Three interfaces, one per role: a **worker tablet** app, an **owner dashboard**
(desktop/tablet/phone), and a **POS Manager** section (`/pos-manager`) for a
trusted non-owner who maintains the catalog and POS mapping.

The owner is newer to this stack — prefer clear, explained changes over clever ones.

## Tech stack (see docs/architecture/decisions/0001-initial-stack.md)

Next.js 16 (App Router) · TypeScript · Tailwind 4 · shadcn/ui · Supabase
(Postgres + Auth + Storage) · Vercel · Zod · Vitest. Two external services only:
Supabase + Vercel.

## Architecture rules (do not violate)

- **Business logic lives in `src/services/` and `src/lib/calculations/`** — never in
  UI components or API route handlers. Routes are thin: validate -> call service -> respond.
- **Only `src/repositories/` touches the database.** Services call repositories.
- **Validate all input with Zod** (`src/lib/validators/`).
- **Money is integer fils** (BHD x 1000). Use `src/lib/calculations/currency.ts`.
  Never do money math in floating-point BHD. Display always 3 decimals.
- **Permissions are enforced in the database (RLS)** and re-checked in services —
  not merely hidden in the UI. Workers must never access financial/profit data.
  Three roles (`profiles.role`): `owner` (everything), `pos_manager` (items incl.
  cost, products/recipes incl. cost & margin, POS mapping/imports — but NO Money,
  EOD, settlements, expenses, or profit data), `worker` (operational submissions,
  cost-free views only). Role→section mapping lives in `src/lib/roles.ts`; guards
  are `requireRole`/`requireRoleApi` in `src/lib/auth.ts` plus `src/proxy.ts`.
- Keep all migrations, types, parsers, and business rules **in the repo** — never
  hide critical logic in the Supabase/Vercel dashboards.

## Business rules that bite (full list in the product brief)

- POS **Sales By Item** drives item quantities, recipe-based inventory usage, and COGS.
  It is **not** the official revenue record — **Daily EOD** is.
- **Complimentary items are already counted in Sales By Item.** Never deduct inventory
  for them a second time. Complimentary logs track the monetary value and link to
  a product when one is selected (or a free-text description for custom items).
  Workers pick from the products table or tap "Other" for custom entries.
- Inventory becomes COGS as it is sold/used/wasted — a purchase is not immediately COGS.
- Costing and valuation use **weighted-average confirmed cost**.
- Worker submissions are recorded with who+timestamp, notify the owner, and go to
  **Owner Review**; voids reverse effects but keep an audit record.
  Workers can delete their own pending (`needs_review`) complimentary logs before
  the owner reviews them.
- POS imports must be **idempotent** — never double-deduct on reprocess.
- **Daily Closing** is not yet implemented (placeholder on the worker home screen).
  Do not build features that depend on a daily-close having run.

## Workflow

- Develop on the assigned feature branch. Commit clearly. Push when a phase is done.
- Before committing: `npm run typecheck && npm run lint && npm run test`.
- Generate DB types after migrations: `npm run db:types`. It reads the isolated
  dev cluster (`scripts/dev-db.sh`), so types track this branch's migrations
  rather than whatever production has applied. `npm run db:types:linked` reads
  production and needs Docker.
- **Migration filenames**: use consistent format. Never mix short (`20260625_`)
  and long (`20260625100000_`) version prefixes for the same date — the Supabase
  CLI can't match them. One migration per version number; no duplicates.
- Never commit secrets, real financial exports, PINs, or customer/employee PII.
  Use `.env.local` (git-ignored); document new vars in `.env.example`.

## Where things are

- Design reference: `docs/design/` (prototype + screenshots). Match it; don't redesign.
- Inventory count accuracy — the two bugs, the fix, and the invariants that must
  keep holding: `docs/audit/INVENTORY-COUNT-ACCURACY.md`. The read-only query that
  previews correcting historical counts: `docs/audit/historical-correction-preview.sql`.
  The owner's audit reports carry real financial figures and are deliberately kept
  OUT of this repo (see `.gitignore`) — ask the owner for them.
- POS pipeline spec: `docs/pos/file-structure.md`.
- Architecture decisions: `docs/architecture/decisions/`.
- Layer guide: `src/README.md`.

## Feature status

**Built and working:**
- Inventory management (owner + POS Manager CRUD incl. cost, worker read-only
  cost-free view, alerts)
- Products + recipes (owner + POS Manager CRUD, linked to inventory items)
- POS Manager role (`/pos-manager`: POS mapping/imports home, products,
  inventory; creations are auto-approved with `created_by` recorded — no owner
  review queue. Accounts are provisioned manually: create the Supabase Auth
  user, then `UPDATE profiles SET role = 'pos_manager' WHERE id = ...`)
- Suppliers (owner CRUD, worker read-only)
- Purchases / receive stock (worker submit → owner review; marking paid
  requires choosing cash/bank and auto-deducts from that account; worker
  cash purchases deduct from register on owner approval)
- POS import pipeline (XLSX upload → item mapping → inventory deduction)
- POS upload calendar (interactive date selection, date validation)
- Complimentary logging (worker picks product or "Other", logs with reason,
  can delete own pending entries; owner reviews/approves/rejects)
- Record Waste (worker submit → owner review → stock deduction on approve)
- Daily Closing / EOD (worker wizard: per-payment-method amounts AND order
  counts — cash, card, BenefitPay, and one row per delivery platform — optional
  Sales By Item XLSX upload step, cash count, review; owner reviews/approves.
  The official daily revenue record; approving does not touch inventory.
  Approving posts cash sales into the register and auto-creates pending
  settlements per channel/platform — see Money.)
- Worker Cash Out from Register (purchase or withdrawal → owner review →
  register cash-out movement on approve)
- Delivery Apps (owner): Settings (per-platform commission % + fixed fee/order,
  active toggle; seeded Jahez/Talabat/Keeta/Beanz), Report (per-platform gross /
  commission / net / received / pending), Settlement (multi-day reconcile).
- Money (owner): Overview (register + bank = total money "have", plus pending
  settlements "still owed" and "should have"), Cash Flow (settlements +
  projection), Money Out (purchases / expenses / payables), Cash Log (manual
  movements per account + register→bank deposit), Upcoming Costs (recurring).
  Money lives in two accounts: register and bank. Confirming/reconciling a
  settlement posts the received amount into the bank. Recording an expense
  auto-deducts from the appropriate account (Cash → register, others → bank);
  deleting an expense reverses the deduction. Payables carry
  `costConfirmed`: a delivery awaiting the owner's cost check is priced at
  whatever the worker typed (often zero), so the owed total is a FLOOR — those
  rows are marked "Not yet priced", their amount is prefixed `≥`, and the tile
  notes how many. The filter and `ageingOf` are unchanged; no audited figure
  moves.
- Owner mobile "More" menu (slide-up sheet for pages not in bottom nav)
- Inventory Count (worker submits blind count → owner reviews variances on a
  detail page → approve reconciles stock; owner can also "remove record" —
  take the count out of the reports but KEEP its stock adjustment, a SOFT
  delete that keeps the record and its lines and is refused on anything but an
  approved count — or "void & revert stock").
  Counts are **editable before AND after approval** (`editCount`): editing an
  approved count reverts its stock from the ledger, replaces the lines, and
  re-runs the reconciliation, so stock follows the corrected numbers. The owner
  can add an item the worker missed (its expected snapshots live on-hand).
- **A count is measured against the position its own business date held, and
  applies a DELTA** (`src/lib/calculations/stock-position.ts`,
  `src/services/count-position.ts`). It does NOT set on-hand to the counted
  amount. The expected position is rebuilt by unwinding later movements from
  live stock, with each receipt dated by `purchases.purchased_on` (not its
  ledger `occurred_on`, which for older rows is the approval day), and with
  purchases and waste still awaiting approval folded in — the goods are on the
  shelf, or already gone, and were counted that way. **Approval order therefore
  does not change the quantity**: receiving stock, counting it, then approving
  in either order gives the same quantity and measures the same variance. A
  zero-variance line writes nothing at all, so a count that agrees with the
  books is identical either way. A variance is priced at the item's *live*
  average (the chain POS and waste also use), so its **value** does still shift
  slightly with the order — bounded by the variance times the price difference.
  The figures and the reasoning for leaving it that way are under "Known
  residual" in `docs/audit/INVENTORY-COUNT-ACCURACY.md`. See also
  `src/services/count-approval-order.test.ts` and
  `supabase/tests/count_reconciliation.sql`.
- **Deliveries and counts record WHEN they happened** (`effective_at`, migration
  `20260820`): nullable, no default, no backfill — NULL means nobody wrote the
  moment down, which is the truth for every pre-migration row, and nothing is
  invented. `effective_on` / `purchased_on` stay the sole authority for WHICH
  DAY a movement belongs to; `effective_at` only orders events within a day, and
  a save is refused when the two contradict (`src/lib/validators/effective-at.ts`,
  compared in Bahrain time via `bahrainInstant` / `bahrainDateOf`, never UTC).
  The forms that capture it prefill the shop's clock; the forms that CORRECT it
  deliberately do not, so an unrelated edit cannot fabricate a time.
- **A delivery dated on the count's own day is settled, not asked.**
  `resolveSameDayOrder` takes, in order: an answer the owner saved
  (`count_receipt_order`), then `effective_at` on both sides, then the
  documented default (goods were on the shelf — right for counting at or after
  close). The answer travelling with a request (`receivedAfterCount`) outranks
  all three; **a present list is complete over the same-day set, an absent one
  is silence**, and the same test decides what gets written, so plan and record
  cannot disagree. Answers are written INSIDE the approval transaction
  (`save_count_receipt_order`) — there is no repository writer — so both re-run
  paths read the same answer and book identical figures. A corrected date or
  time that contradicts a saved answer is reported in `orderConflicts` and
  refused until confirmed; the owner can keep it, clear it
  (`forgetSavedOrderFor`) or replace it. **Timestamps do not make mid-day counts
  reconcile**: POS Sales By Item is a daily total per item, so the day's sales
  cannot be split around the count. See `supabase/tests/count_order_atomicity.sql`.
- **Approving a count is ONE transaction** (`apply_count_approval`, migration
  `20260819`; reverting is `revert_count_stock`). The service computes a plan —
  per line, a signed quantity and value delta plus the position it was computed
  against — and the function applies all of it or none. It refuses a count that
  is not in the expected status, so a retry or two concurrent approvals adjust
  once, and it re-checks the plan's inputs under row locks, so a POS import or
  delivery landing mid-approval is detected rather than overwritten. All
  arithmetic stays in TypeScript; the function decides only the status gate and
  the guard. See `supabase/tests/count_approval.sql`.
- **Correcting a count is ONE transaction too** (`apply_count_edit`, same
  migration): the guard, the revert, the header, the line set, the re-applied
  plan, the status last. A failure part-way leaves the count, its lines and the
  shelf exactly as they were. The plan is computed BEFORE the revert, against
  the position it will leave (the count's own usage rows added back), and each
  line's `qty_before`/`value_before` is re-checked against the locked row after
  the revert, so the prediction is verified rather than trusted. Note
  `liveDeltaByItem` moves only the live figures a line is *planned from* — the
  EXPECTED position is already invariant across the revert, because
  `excludeSourceId` unwinds the count's own rows either way. Line ids are minted
  in the service, since the plan addresses lines by id.
- **Changing a pending purchase or waste entry that an approved count folded in
  needs explicit confirmation** (`src/services/count-impact.ts`). The count was
  measured against a position that included it, so rejecting, cancelling,
  re-sizing or re-dating it leaves that count's stock wrong. The service names
  the affected counts and what the change does to each; `rejectPurchase`,
  `cancelPurchase`, `updatePurchase`, `reviewWaste` (reject) and `editWaste`
  refuse with 409 + the impact until the request carries `confirmCountImpact`.
  Nothing is forbidden — a pending record is often wrong because a human erred.
  The remedy is `reconcileCount` (`action: "rerun"`), which re-runs the count
  through the SAME plan builder, applier and transaction as `editCount` while
  restating no number; it is offered in the warning panel and on the count page.
  One worker-facing refusal: a worker cannot delete their own pending waste
  entry an approved count depended on (they cannot see the figures or re-run a
  count), and is told the owner can.
- **The count review page previews the money before approval** (`previewCount`),
  from the same functions the approval uses: per-line and net value, pending
  work for that date, same-day deliveries, and items left uncounted shown
  distinctly from a counted zero. A `fingerprint` over the inputs travels with
  the approval; if anything moved since the page loaded, the approval is
  refused with 409 (`COUNT_PREVIEW_STALE`) rather than booking figures the
  owner never saw.
- **Partial counts are deliberate and supported.** A blank writes no line and
  adjusts nothing (a counted `0` does). The worker form always confirms when
  there are blanks, listing every skipped item, and never blocks. It also warns
  on a quantity the wrong size without revealing the expected number
  (`src/lib/calculations/count-sanity.ts` — a rounded ratio cannot be inverted,
  so counting stays blind).
- **Per-line control on an approved count** (`excluded_at` on
  `inventory_count_items`): the owner can take ONE line out of the reports while
  leaving every other line's reconciliation intact — either keeping its stock as
  counted (for a difference that is not a real loss or gain, e.g. finding stock
  already paid for in an earlier period) or reverting that item's stock too.
  Excluding deletes the line's ledger rows, so Losses/Profit/usage stop counting
  it with no report-side changes; the line is kept and marked, and `restoreCountLine`
  puts it back by re-reconciling. Exclusions survive `editCount`. Note a line
  excluded with stock KEPT has no ledger rows, so a later whole-count void does
  not undo its stock change — intended.
- Count Report (`/owner/inventory-count/report`): every count in a period with
  per-item differences and each item's cumulative variance ("repeat
  offenders"), filtered on the business date.
- Inventory usage ledger (`inventory_usage`): every POS deduction, waste
  approval, and count variance writes per-event rows with cost, preserving
  product/group attribution. POS deductions and waste no longer clamp at
  on-hand — **stock can go negative** (shortfall costed at the item's
  `last_unit_cost_fils` fallback) and negative items raise alerts.
- Profit Reports (owner): full P&L for any month/date range — revenue per
  method + delivery platform from EOD, COGS by product/group/item from the
  ledger, complimentary cost shown as an "of which" inside COGS (never
  deducted twice), expenses by category, fees, losses, net profit.
- Losses (owner): period report of waste by item, count shrinkage by item,
  operational usage adjusted out of losses, complimentary given away, and
  balance-adjustment shortages/overages. Item rows link to a per-item
  drill-down (`/owner/losses/[itemId]`) listing every ledger movement.
- **Loss reclassification** (`usage_class` on `inventory_usage`): a waste or
  shrinkage row can be marked `used` (legitimate internal consumption — napkins,
  cleaning, testing) or `sold` (the POS button was never mapped), whole or in
  part. Partial adjustments SPLIT the row, apportioning cost by quantity with
  the parent keeping the rounding remainder, so the pair sums exactly to the
  original. Reclassifying is a **reporting move only**: it never touches stock,
  never changes `occurred_on`, and never changes net profit — Profit stays keyed
  on `source_type`, not `usage_class`. Reverting merges a split back.
- Used vs Wasted (on the Losses page): per-item and shop-wide consumption mix
  (sold / used / wasted / shrinkage) as percentages **of value**, plus a waste
  rate. Overage is excluded from the denominator — stock found was never
  consumed. Threshold + arithmetic live in `src/lib/calculations/usage-mix.ts`
  (`WASTE_ALERT_PCT`, default 5). Items above it raise an owner-only
  `high_waste` alert over a trailing 30 days; low-volume items are suppressed.
- Money → Adjust Balances: owner enters the actually-counted register/bank
  amount; diff is logged (`balance_adjustments`) and posted as a
  `balance_adjustment` cash movement (affects P&L by default); history +
  drift report; deleting a check reverses its movement.
- Complimentary approvals snapshot recipe cost (`cost_fils`) for reporting.
- Inventory Insights (owner): 7/30-day consumption rates from the ledger,
  stock-out predictions, reorder suggestions in whole purchase units,
  fast-mover ranking.
- Waste detail page + owner void of approved waste (restores stock exactly
  from its ledger rows). Waste is also **editable before and after approval**
  (`editWaste`) — quantity, reason, note, business date. Editing an approved
  entry reverts and re-applies the consumption, preserving any reclassification.
- Inventory items can be **deleted** (soft delete) from the owner detail page
  and the POS-manager edit page. The confirmation lists the recipes that use the
  item and the stock value being written off; history is kept so past reports do
  not move.
- **Business dates on counts and waste** (`effective_on`): the date a loss is
  reported on, independent of when it was counted or approved. Counting last
  month's shelves today books the shrinkage to last month — stock still updates
  now. Services fall back to `todayInBahrain()`. POS imports already used their
  report date. Loss reports and the count report all filter on business date.

**Not yet built (placeholders only):**
- Mark Item Opened (worker quick action)
- AI Insights (owner page)
