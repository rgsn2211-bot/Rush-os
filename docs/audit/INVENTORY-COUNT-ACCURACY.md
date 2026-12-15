# Inventory count accuracy — technical reference

Why counts used to be wrong, what the fix is, and the invariants that must keep
holding. **No figures from the business are in this file**; the audit reports
that carry them are kept outside the repository by the owner's decision.

Written 2026-12-08 alongside the change described below.

---

## The two bugs

### BUG 1 — a count was measured against *today's* stock

`reconcileCountLine` compared the counted quantity with
`inventory_items.stock_base_qty` — the position **now** — and **set** on-hand to
the counted figure. Every movement between the count being taken and the owner
approving it was therefore erased from the quantity *and* re-booked as shrinkage
or overage, on top of the COGS the POS import had already charged for it.

The submission snapshot (`inventory_count_items.expected_base_qty`) was stored
and displayed, but was **not** what the ledger used. So the variance on the
review page was not the variance booked.

How to see it in any instance: for each approved count, compare the sum of
`inventory_count_items.variance_base_qty` (what the owner reviewed) with the sum
of that count's `inventory_cost_history.qty_delta` (what was applied). They
diverge exactly for counts approved with a lag, and agree for counts approved
the same day.

### BUG 2 — purchase stock landed on the approval date

`approvePurchase` stamped the stock movement with `today()` instead of the
stored `purchases.purchased_on`. The ledger then could not say what the shelf
held on any past date, which is what BUG 1's fix needs. `recordPurchase`
already set `receivedOn: purchasedOn` for an owner's own purchase, so the fix
was to follow the convention the file had.

`receivePurchaseByOwner` deliberately still uses `today()`: there
`purchased_on` is the day the order was **placed**, so dating stock to it would
push receipts earlier by the lead time — the same class of error reversed.

### How they met

The scenario that exposed both: a worker receives stock and submits the
purchase; before it is approved they count the shelf, including those goods;
the owner approves the count, then the purchase. Count-first added the goods
twice and booked a phantom overage. Purchase-first deleted the delivery and
booked a phantom shortage. Either way the books depended on the order of two
clicks.

---

## The fix

### Position as at a business date

`src/lib/calculations/stock-position.ts` + `src/services/count-position.ts`.

A count's variance is measured against the position the books held **on the
count's own business date**, and applied as a **delta** — never as an absolute
set. Three sources are needed to answer "what did the books say was there?":

1. **`inventory_cost_history`**, the landed movements. Each receipt's date is
   resolved through `purchases.purchased_on` at read time (`effectiveMovementDate`),
   so historical rows are never rewritten.
2. **Receipts recorded but not yet approved.** The goods are on the shelf and
   were counted; the ledger has no row for them yet.
3. **Waste recorded but not yet approved.** The goods are already off the shelf
   and were not counted; the ledger has no row yet.

Leaving (2) and (3) out is what made approval order matter — and the first
version of this fix omitted them and still failed the regression test. They are
quantity-only by design (`PendingMovement`): a pending receipt may carry no cost
yet, and pending waste is valued at approval, so neither has a value that could
honestly be added. The variance is priced from the item's own cost instead.

`positionAsAt` unwinds **backward** from live stock rather than summing the
ledger forward. Arithmetically identical where the ledger reconciles, but it
degrades to the live figure instead of to zero where it does not — a forward sum
read an item with no ledger history as an empty shelf and booked the whole
on-hand as an overage.

Read in four queries regardless of how many items the count covers.

### The delta model

`applyCountVariance` holds the unit cost constant at `fallbackUnitCostFils`
(live average → `lastUnitCostFils` → `defaultCostFils`) — the same chain POS
deductions and waste use. Landing on exactly zero writes the value off exactly,
with no rounding crumb. This also removed a revaluation leak: the old absolute
set recomputed the average when quantity passed through zero, which could leave
an item averaging more than its highest purchase price.

**A zero-variance line writes nothing at all** — no stock write, no cost-history
row, no usage row — so a balanced count leaves no rows behind.

### Same-day deliveries

A delivery dated on the count's own day may or may not have been on the shelf
when the shelf was counted. Until `20260820` a movement carried a **date and no
time**, so the order could not be derived at all — only asked, and asked again
on every re-run, which meant asking the owner weeks later to remember a delivery
time. That was the defect this section now describes the fix for.

**`effective_at`** (migration `20260820`) records the real moment on a delivery
(`purchases.effective_at`) and on a count (`inventory_counts.effective_at`). It
is **nullable with no default and was not backfilled**: NULL means *nobody
recorded it*, which is the truth for every row that predates the migration, and
nothing is invented. The business date — `purchased_on` / `effective_on` — stays
the sole authority for which day a movement belongs to; `effective_at` only
orders events **within** a day, and a save is refused when the two contradict
(`src/lib/validators/effective-at.ts`, compared in **Bahrain** time, never UTC).

The order of one (count, delivery) pair is settled by
`resolveSameDayOrder` (`src/lib/calculations/stock-position.ts`), in this
precedence:

1. **An answer the owner saved** in `count_receipt_order` for that exact pair.
2. **Derived** from `effective_at` on both sides, compared as instants so `Z`
   and `+03:00` renderings of one moment tie. A tie resolves to on-the-shelf.
3. **The documented default**: the goods were already on the shelf — right for a
   shop counting at or after close.

A saved answer outranks the clock on purpose: it is a human judgement about two
specific events, recorded deliberately, and a judgement about a fixed pair of
events does not rot. What *can* invalidate it is a change to either event, and
that is what `findReceiptOrderConflicts` (`src/services/count-impact.ts`)
detects — a corrected date or time that the saved answer now contradicts is
refused with 409 until confirmed, and the owner can keep the answer, clear it so
the times decide (`forgetSavedOrderFor`), or replace it.

The answer travelling with a request (`receivedAfterCount`) outranks all three,
so the preview's figures move as the owner clicks. **A present list is a
complete answer over the same-day set** — an id in it arrived after, an id left
out of it arrived before — and an **absent** list is silence, which answers
nothing. The same present/absent test decides what gets written, so the figures
a count is planned from and the answer recorded against it cannot disagree.

**The answers are written inside the approval transaction**
(`save_count_receipt_order`, called from `apply_count_approval` and
`apply_count_edit` between applying the lines and setting the status). There is
deliberately **no repository writer**: a successful count must never be left
without the answers it was planned from, and an answer must never survive an
approval that failed. `supabase/tests/count_order_atomicity.sql` asserts both
directions on a real engine.

#### Where a timestamp does NOT help

- **Mid-day counts still do not reconcile.** A count taken during trading has
  two unknown terms: that day's deliveries, and that day's sales *up to the
  moment of counting*. Timestamps fix the first. The second is unobtainable —
  POS **Sales By Item** is a period total per item with no timestamps of any
  kind (`docs/pos/file-structure.md`), so the day's usage cannot be split into
  before and after. A count at or after close has no sales term, and that is
  the only kind that reconciles exactly. This is a procedural rule, not
  something the software can solve, and the count form says so.
- **The same-day set is still selected by `purchases.purchased_on`**
  (`getPurchaseReceiptTiming` → `ReceiptDates` → `sameDayReceipts`), not by
  `received_on`. For a delivery the worker records at the door — the common
  case — those are the same day. For an **order placed in advance and received
  later** they are not, so the pair is matched against the day the order was
  placed. Recording a real arrival time makes the derivation give the right
  answer anyway (goods that arrived on the 6th compare as after a count on the
  4th), but the *selection* is still by the order date. Changing it would move
  what a re-run of an existing count computes, so it is deliberately left
  alone and noted here rather than fixed in passing.

### Preview and staleness

`previewCount` computes what approving would book, from the same functions the
approval uses, and writes nothing. It carries a `fingerprint` over every input
that decides the outcome, including the unit cost. `reviewCount` recomputes it
and refuses with `COUNT_PREVIEW_STALE` (HTTP 409) if it moved — so a delivery
landing, waste being approved or a POS file being imported between page load and
the click cannot book figures the owner never saw. The check runs before any
write, so a refusal leaves the count untouched.

Callers that pass no fingerprint (scripts, a historical re-run) are not gated.

Since `20260820` the guard also covers the two **count-scoped** ordering inputs,
which change which deliveries the expected position includes without moving any
stock, so no item-keyed term can see them:

| Guard key | What it pins |
|---|---|
| `count_effective_at` | The count's own recorded moment, as epoch milliseconds, or `-` for none |
| `receipt_order` | Every saved answer for this count, as `purchase_id:0|1` |
| `pending_purchases` | Now `id:purchased_on:epoch-millis`, so a corrected arrival time is a change |

Both are checked by **key presence** (`p_guard ? 'key'`), not by a non-null
value, because `-` is itself a meaningful reading that must be verified rather
than skipped — and a guard from a caller that predates the terms still applies
the rest. `check_count_order_guard` reads **without locking**, which is safe
only because the appliers take `SELECT … FOR UPDATE` on `inventory_counts`
first and every writer of either input must take that same lock; its SQL comment
says so.

Every cross-language comparison is spelled in **epoch milliseconds**, never as
text: Postgres renders a `timestamptz` as `2026-12-01 19:00:00+00` while
PostgREST hands JavaScript `2026-12-01T19:00:00+00:00`, and comparing those as
strings would have refused every approval of a timed receipt as stale.

---

## Invariants — do not break these

| Invariant | Guarded by |
|---|---|
| **Approval order does not change the quantity.** Receive, count, then approve in either order → identical quantity, and an identical variance measured. When the count agrees with the books, identical value and COGS too (nothing is written). | `count-approval-order.test.ts` |
| A correct count with a delivery landing between count and approval writes **zero** usage rows. | `count-approval-order.test.ts` |
| A daily closing approved after a count has **no** inventory effect. | `count-approval-order.test.ts` |
| Waste submitted before a count and approved after it is deducted **once**. | `count-approval-order.test.ts` |
| A receipt's ledger row carries the **receipt** date, not the approval date. | `count-approval-order.test.ts`, `purchase-edit.test.ts` |
| The preview equals the booking, line for line and in total. | `count-preview.test.ts` |
| The preview writes nothing. | `count-preview.test.ts` |
| A blank count line writes no row and adjusts nothing; a counted `0` writes the stock off exactly. | `count-preview.test.ts`, `count-approval-order.test.ts` |
| A stale fingerprint is refused and leaves the count pending. | `count-approval-order.test.ts` |
| Re-running counts in date order telescopes to a closed form. | `count-chain.test.ts` |
| `1 pc = 100 pc` cannot be stored. | `unit-config.test.ts` |
| The count warning never reveals the expected quantity. | `count-sanity.test.ts` |
| A refused approval writes **nothing** — not the shelf, not either ledger, not the line's value, not the status. | `count-preview.test.ts` |
| The ledger explains the shelf exactly, in both approval orders. | `count-approval-order.test.ts`, `count_reconciliation.sql` |
| Fractional base quantities sum exactly; no rounding crumb is left behind. | `count_reconciliation.sql` |
| Stock may go **negative**, on the shelf and in the ledger. | `count_reconciliation.sql` |
| A counted `0` stores; a **negative** counted quantity is refused by the database. | `count_reconciliation.sql` |
| "Remove record" keeps the lines — a hard delete would cascade them away. | `count_reconciliation.sql`, `waste-count-control.test.ts` |
| A receipt approved late still dates to its arrival, and an orphan row falls back to its ledger date rather than NULL. | `count_reconciliation.sql` |
| Waste reported in one month for another books to its business date. | `count_reconciliation.sql` |
| The chained `lag()` recurrence reproduces the closed form on real tables. | `count_reconciliation.sql`, `count-chain.test.ts` |
| A worker can read **no** cost history and **no** usage ledger, so no position or COGS leaks; their own count stays readable. | `count_reconciliation.sql` |
| **Approving a count is one transaction.** A failure part-way applies none of it — not the first line's stock, not a ledger row, not a line value, and the count stays pending. | `count_approval.sql` |
| Approving the same count **twice** adjusts once; the second is refused by the status gate. | `count_approval.sql`, `count-atomic-approval.test.ts` |
| Two **concurrent** approvals queue on the count's row lock; the loser finds the status the winner left. | `count_approval.sql` (verified with two live sessions) |
| A plan computed against a position that has since moved is **refused at write time**, under the row locks — live stock, a ledger row that nets to zero, a pending receipt or waste entry appearing, and a receipt re-dated. | `count_approval.sql` |
| Reverting an approved count is one transaction, is exact, and leaves later movements alone. | `count_approval.sql` |
| A refusal reaches the owner as itself: refresh the figures, or the count was already reviewed. | `count-atomic-approval.test.ts` |
| **Correcting a count is one transaction.** Revert, header, line set and re-apply all land or none do — a failure part-way leaves the count, its lines and the shelf exactly as they were. | `count_approval.sql` §8, `count-atomic-edit.test.ts` |
| A correction's plan is measured against the shelf the revert **will** leave, and the applier re-checks that prediction under the row locks before writing. | `count_approval.sql` §8, `count-atomic-edit.test.ts` |
| The staleness guard runs **before** the revert, so a refused correction never takes the old effect off. | `count_approval.sql` §8 |
| Changing a pending purchase or waste entry an approved count folded in is **refused until the owner confirms**, and nothing is written when it is. | `count-impact.test.ts` |
| Re-running the count afterwards lands back on the counted figure exactly, with the ledger reconciled. | `count-impact.test.ts`, `count_approval.sql` §7 |
| A change that touched no approved count needs no confirmation: a later date, a delivery entered after the approval, a pending count, an excluded line, a cost-only edit. | `count-impact.test.ts` |
| An owner can **actually call** the appliers as the role PostgREST uses (`authenticated`, identity from the JWT claim) — a full approval and a full correction, end to end. | `function_privileges.sql` |
| A worker holding the same `EXECUTE` privilege still **moves no stock and writes no ledger row** through the internal helpers, because RLS and not the grant is the control. | `function_privileges.sql`, `purchase_edit.sql`, `closing_approval.sql` |
| No caller-rights function a session can call in turn calls one it **cannot** execute — the whole-schema form of a trap that would break every approval at run time. | `function_privileges.sql`, `staging-verify.sql` |

The TypeScript tests assert what the services **decide**, against a fake
Supabase. `supabase/tests/` asserts what the database **does** with those
decisions: `count_reconciliation.sql` covers real `numeric` and `bigint`
arithmetic, the CHECK constraints, the `ON DELETE CASCADE`, the receipt-date
join, the pending-movement union, the `lag()` recurrence and RLS;
`count_approval.sql` covers the transaction itself — rollback, retry, the
status gate, the staleness guard under row locks, and reverting.

`function_privileges.sql` covers the half both of those still miss. The
service tests have no engine to refuse anything, and every other file here runs
as the cluster superuser, which bypasses `EXECUTE` checks and RLS alike — so
nothing proved that the appliers can be called by the role that actually calls
them. They are deliberately **not** `SECURITY DEFINER`, which keeps RLS as the
control but means Postgres checks `EXECUTE` on each nested call against the
caller: an entry point whose helper the caller cannot execute fails at run time
with `permission denied for function`, every time, with nothing in the schema
shape to show it. That file drives a real approval and a real correction as
role `authenticated`, asserts the whole-schema invariant, and then checks the
other direction — that a worker with the same privilege still writes nothing.

A note on the `REVOKE EXECUTE ... FROM PUBLIC` lines in the migrations: they
mark a helper internal, and that is all they do. Supabase grants `EXECUTE` on
every new `public` function to `anon`, `authenticated` and `service_role` by
default privilege, so revoking PUBLIC strips only the implicit grant. RLS is
the boundary. `supabase/dev-shim.sql` reproduces those default privileges so
the disposable cluster answers the way production does.

Run them all with `scripts/dev-db.sh test`.

### How an approval is applied

The service computes a **plan** — one line per counted item, each a signed
quantity and value delta plus the position it was computed against — and
`apply_count_approval` (migration `20260819`) applies the whole plan in one
transaction. All the arithmetic stays in TypeScript: which position the count
is measured against, the variance, the unit cost chain, whether a zero-variance
line writes anything. The function decides only two things, from state it reads
under its own locks: whether the count may be approved at all (the status, read
`FOR UPDATE`), and whether the plan's inputs still hold (the guard).

Both staleness checks are needed and they are different. The `fingerprint` the
owner's page carries is compared in the service, so an approval of a stale page
is refused before anything is read — but it runs over a different connection
from the writes, so it cannot close the window on its own. The guard is
re-checked inside the transaction with every row locked, and that is the one
that holds under concurrency.

### How a correction is applied

Correcting a count has two halves that must not come apart: take the old stock
effect off, then put the corrected one on. They used to be two round trips, so a
failure between them left the count still marked approved with its stock
reverted and its ledger rows gone — the shelf short by the whole original
variance, and nothing on the count to say so.

`apply_count_edit` (same migration) does all of it at once: the guard, the
revert, the header, the line set, the re-applied plan, the status last.

Closing that window moved the arithmetic earlier. The plan is computed **before**
the revert, against the position it will leave — the count's own usage rows
added back, which is exactly what `revert_count_stock` does. Each line carries
that position as `qty_before` / `value_before`, and the applier compares them to
the locked row *after* reverting, so the prediction is verified rather than
trusted: if it were ever wrong the correction is refused, not applied.

Two consequences worth stating, because they are easy to get wrong:

- **The expected position is invariant across the revert.** `excludeSourceId`
  already unwinds the count's own ledger rows, and the revert changes live stock
  by exactly the sum of those rows, so unwinding them from either side of it
  lands on the same number. `liveDeltaByItem` therefore moves only the live
  figures a line is *planned from*, never the unwind's starting point —
  adjusting both would subtract the count's effect twice. (It was wrong in
  exactly that way for one run during development; three tests caught it.)
- **Line ids are minted in the service**, because the plan applied in the same
  transaction addresses lines by id. A line that survives a correction keeps the
  id it had, so an exclusion stays attached to the line it was made on.

### A pending delivery changed AFTER the count that counted it — handled

An approved count's variance is measured against a position that folds in
receipts still awaiting approval. That is the fix for the owner's milk case and
it is right: the goods were on the shelf and were counted. **Approving** that
receipt later lands on the counted figure exactly.

**Rejecting it, or editing its quantity or date, does not.** Those change an
input the count was already measured against, and nothing re-runs the count:

| 10 L on the books, a 12 L delivery recorded for the count day, 21 L counted | Shelf after |
|---|---:|
| count approved, then the delivery approved | 21,000 ml ✓ |
| count approved, then the delivery **rejected** | 9,000 ml — **out by the whole 12,000** |

The count booked a 1 L shortage against an expected 22 L. If the delivery never
arrived, the 21 L counted means the books were understating by 11 L, so the
count should have booked an 11 L overage instead.

The remedy is one the owner already has, and it is exact: re-run the count with
the same counted numbers (`editCount`), which reverts its effect and re-applies
a plan recomputed from the position as it now stands — it lands back on 21,000
with the ledger reconciled. All three cases are pinned in
`supabase/tests/count_approval.sql` §7.

#### What now happens

`src/services/count-impact.ts` answers the question the owner could not see:
before a pending purchase or waste entry is rejected, cancelled or edited, it
finds the approved counts that folded it in and says what the change does to
each — per item, how far the shelf will be left out, in stock units and in fils.

The rule is deliberately narrow, so a warning means something:

| Condition | Why |
|---|---|
| the record is still **pending** | only a pending record is folded in as pending work; an approved one is in the ledger, where the count read it like any other movement |
| the count is **approved** | a pending count has booked nothing and will be measured afresh whenever it is approved |
| the record's business date is **on or before** the count's | a delivery that arrived after the shelf was counted was never on it |
| the count has a **non-excluded line** for one of the record's items | an excluded line is out of the reports by the owner's own decision |
| the record existed **when the count was approved** (`createdAt <= reviewedAt`) | one entered afterwards was not part of the position the count was measured against |

Guarded entry points: `rejectPurchase`, `cancelPurchase`, `updatePurchase`,
`reviewWaste` (reject) and `editWaste`. Each throws `CountImpactError`, which
the route answers as **409 with the impact attached**, and goes through unchanged
once the request carries `confirmCountImpact`.

**Nothing is forbidden.** A pending record is often wrong precisely because a
human made a mistake, and refusing to let the owner fix it would be worse than
the inconsistency. The requirement is only that it is never silent.

A **date** change counts as much as a quantity change: moving a delivery to a
day after a count takes it off the shelf that was counted, even though its
quantity did not move.

#### The remedy, reusing what already existed

`reconcileCount` (`src/services/inventory-count.ts`) re-runs an approved count
against the books as they now stand, keeping every counted number. It goes
through the **same** plan builder, the same applier and the same single
transaction as `editCount`; the only difference is that it restates nothing, so
a stored base quantity never has to survive a round trip through stock units.
Exposed as `action: "rerun"` on `PATCH /api/inventory-count/[id]`.

It is reachable twice over, on purpose:

- from the warning panel, straight after the change, which stays on screen
  saying the stock is wrong until each count is re-run;
- from the count's own page at any time, so a browser closed half way through
  cannot leave the stock wrong with nowhere to put it right.

The same-day answer is **saved** against the count (`count_receipt_order`) and
read back by both re-run paths, so neither has a payload to lose and both book
identical figures. That was the point of storing it: the warning panel's re-run
used to post `{action:"rerun"}` alone, so a count re-run from there and the same
count re-run from its own page could produce different numbers. The toggles are
still shown on an approved count, now seeded from the answer in force, and the
panel says which of the three settled it.

A change that contradicts a saved answer — a corrected date or time, or a
delivery moving off the count's day — is reported in `orderConflicts` beside the
stock impact and refused until confirmed. The conflict rows carry **no re-run
button**, deliberately: re-running would simply re-apply the answer in question.
The owner is sent to the count, where the answer can be kept, cleared or
replaced and the figures previewed before anything is booked.

#### The one restriction this adds

A worker cannot delete their own pending waste entry that an approved count
depended on. They cannot be shown the consequence (workers see no financial
data) and cannot re-run a count, so the entry stays and they are told the owner
can remove it. Every other entry still deletes. This is the narrowest refusal
that keeps the books honest, and it falls on the worker, never on the owner.

#### Still out of scope

Reversing an **approved** purchase or waste entry that an approved count was
measured against. There the quantity is in the ledger, where the count read it
like any other movement, and `cancelPurchase` / `voidApprovedWaste` already
unwind it as a dated movement of its own. The count's variance is unaffected by
that reversal in quantity terms; what moves is the period the goods belong to.
Deliberately left alone.

---

### Known residual — a variance is priced at the live average

`reconcileCountLine` prices a variance with `fallbackUnitCostFils(item)`, the
item's **live** average, deliberately: a missing litre then costs exactly what
a sold litre costs, and the stock that stayed on the shelf is never revalued.
But "live" depends on whether a pending receipt has landed yet, so the *value*
of a variance — not its quantity — still depends on approval order:

| 10 L at 0.500 on the shelf, a 12 L case in at 0.600, 1 L missing | Variance | Priced at | Booked |
|---|---:|---:|---:|
| count approved first | −1000 ml | 0.500000 | 500 fils |
| purchase approved first | −1000 ml | 0.554545 | 555 fils |

A 55-fil spread on a 1000 ml shortage. It is bounded by the variance times the
price difference, so it scales with the real loss — not with the delivery,
which is what BUG 1 did (there the whole delivery quantity was re-booked). The
three cases in `count-approval-order.test.ts` under *"a real shortage counted
while a delivery is still pending"* pin it so it cannot grow unnoticed.

Left as it is on purpose. Pricing a count at a historical average instead of
today's would close the gap but break the "a missing litre costs what a sold
litre costs" rule this function is built on, and would mean counts valuing
stock on a different basis from POS and waste. That is a costing-policy
decision for the owner, not a change to slip into a verification pass.

---

## Worker-side changes

- **The unit stays visible.** The caption used to be *replaced* by the
  conversion as soon as the worker typed, so the one fact they needed while
  typing vanished exactly then; and where the stock and base units matched it
  said nothing at all. It now always reads "Counted in X · 1 X = n Y · 1 pack =
  m X", with the unit also beside the input.
- **A wrong-size number is questioned, blindly.**
  `src/lib/calculations/count-sanity.ts`. With stock on the books, a count at or
  above `COUNT_WARN_MULTIPLE`× the expected amount asks about the *ratio* — a
  rounded multiple cannot be inverted back to the expected figure, so counting
  stays blind. With nothing on the books (stock may go negative here) there is
  no ratio, so the signal is a stock-unit figure at or above the pack size,
  which is almost always base units typed into a stock-unit box. It never
  blocks.
- **Partial counts are deliberate and supported.** A blank writes no line. The
  form always confirms when there are blanks, listing every skipped item, and
  offers "Continue counting" or "Confirm and submit partial count".
- **One time box, prefilled with the shop's clock.** "Counted at" sits beside
  "Apply losses to" on the count form, and "Arrived on" + "Time" on both receive
  forms, each prefilled from `todayInBahrain()` / `nowTimeInBahrain()` and
  editable. A normal submit needs no extra taps; a delivery logged after the
  rush can say when it actually came. The pair is converted by
  `bahrainInstant(date, time)`, which applies the `+03:00` offset — concatenating
  a `Z` would record every event three hours early, the same class of error as
  the UTC `today()` that `src/lib/dates.ts` exists to prevent.
- **The count form states the end-of-day rule.** Because Sales By Item carries
  only daily totals, it says plainly that a count reconciles exactly only
  against end-of-day quantities. Short, factual, non-blocking.

Counting is blind by **convention, not access control**: `InventoryItemOps`
already carries `stockBaseQty` to the worker's browser, and the worker inventory
page displays on-hand. The count form simply does not show it.

---

## Owner-side changes

- The review page shows per-line and net money **before** approval, sorted by
  value, with pending work for that date, same-day deliveries, and uncounted
  items shown distinctly from a counted `0`.
- While a count is pending, the table renders the **preview**, not the stored
  lines: the stored `expected_base_qty` is the on-hand at the moment the worker
  typed, which is not what the approval measures against.
- **"Remove record" is a soft delete** and refuses anything but an approved
  count. It previously had no status guard and hard-deleted the record and its
  lines, so one click could destroy a submission the owner had not yet seen.
  The record and lines are kept, status goes to `voided`, and a note records
  that the stock change was deliberately kept — which is what distinguishes it
  from a void, where the stock went back. Only the usage rows go, which is what
  takes it out of the reports.
- **Correction forms do NOT prefill a time.** The owner's purchase edit and
  count edit each take a time box initialised from what is stored, and blank
  where nothing is. That box is opened weeks later to fix something else, and a
  helpful default would turn "nobody wrote it down" into a fabricated fact.
  Three intentions travel distinctly: a time typed is recorded, a cleared box on
  a record that had one erases it (`effectiveAt: null`), and an untouched blank
  says nothing at all (field omitted → `p_set_effective_at = false`). Emptying
  the *date* while a time is typed does not erase the time: the stored date is
  used instead.
- **The review page says where each ordering answer came from** — "Saved by
  you", "Worked out from the recorded times", "Assumed on the shelf — no times
  recorded" — with each delivery's recorded time or "time not recorded", and a
  "Clear saved answer" action that previews the figures the clock would give
  before anything is booked. The three are different degrees of confidence, and
  showing an assumption as though it were a judgement is how the owner ended up
  being asked to remember a delivery time weeks after the fact.

---

## Payables and unpriced deliveries

`Payable.costConfirmed` (`src/types/money.ts`) is false for a delivery still
awaiting the owner's cost check. Its price is whatever was typed at the door,
and an order drafted with no expected price carries **zero** — so a zero-cost
pending delivery makes the owed total understated while the list beside it looks
complete. The defect was never that the row is there; it is that the figure
reads as the whole story.

The fix is to **say so, not to change the arithmetic**: `getPayables` keeps the
same `status !== "voided" && !isPaid` filter, `ageingOf` is untouched, and no
audited figure moves by a fil. Payables marks those rows "Not yet priced",
prefixes their amount with `≥`, and the Money tile notes "+ N deliveries not yet
priced" beside the total.

---

## Correcting historical counts

`src/lib/calculations/count-chain.ts`.

Re-running several counts is not several independent corrections: each count is
measured against a position an earlier correction is part of, so they must run
in **date order**. The chain collapses. With `c_j` the counted figure, `S_j` the
non-count movements up to that date and `V_j` the running variance total:

```
expected_j = S_j + V_(j-1)
v_j        = c_j − expected_j
V_j        = V_(j-1) + v_j = c_j − S_j      <- telescopes
v_j        = (c_j − S_j) − (c_(j-1) − S_(j-1))
```

Each count's cumulative effect depends only on its own counted figure and the
movements up to its own date, and the stock left at the end is the last count
carried forward through everything since. `count-chain.test.ts` proves the
formula agrees with the services by running real counts through `reviewCount`
with deliveries in between.

`docs/audit/historical-correction-preview.sql` applies it read-only to produce a
before/after preview. **Applying a correction is the existing owner "Edit
counts" button with the same quantities re-saved**, in date order — no
migration, no data surgery, nothing deleted. Counts keep identity, submitter,
status and dates, and `inventory_cost_history` stays append-only.

Preconditions: the ledger must reconcile to live stock per item; every purchase
ledger row must join to a `purchases.purchased_on`; and pending receipts must be
approved **before** the re-run, or the items on them read low.

---

## Configuration guard

`stock_unit` and `base_unit` holding the same word with `base_per_stock ≠ 1` is
not a conversion, it is a mislabelled unit: every screen then asks the worker to
count in that unit while the number is read as packs. Unlike the free-of-charge
guard there is no honest reading to confirm, so `unitsGuard` **refuses** it, on
creates and on edits, and the item form replaces the conversion input with
"1 X = 1 X" whenever the two units match. The edit schema is its own export
because a refinement cannot survive `.partial()`, and it only fires when the
payload carries both units, so unrelated edits are not held hostage.
