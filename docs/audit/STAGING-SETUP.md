# Staging setup — exactly what you need to do

Everything that could be built and tested without your Supabase account is
done. What is left needs two things only you can provide: **a staging Supabase
project** and **its connection string**. This document is the whole procedure.

Reading time about ten minutes. Your part is roughly 30 minutes of clicking and
waiting, most of it waiting.

**Production is not touched at any point in this document.** The one command
that reads production is a dump, which is a read. Nothing here migrates,
modifies or deploys production.

---

## What is already proven, so you know what you are checking

Run against a local Postgres cluster seeded with production's shape — 159
closings, 11,772 usage rows, 2,844 POS sales rows, 804 settlements, 187
settlement payments:

- **All 24 migrations apply** to a database at the seed's baseline — of which
  **23 are already live in production and only `20260819` is actually pending**.
  The rehearsal now says which is which, because conflating the two was a real
  bug: `LAST_APPLIED` sat at `20260726` long after production had reached
  `20260818`, so the run announced "24 migrations applied" when 23 of them were
  already there. It passed and proved nothing about the deploy in hand. The
  script now carries two boundaries — `SEED_BASELINE` (the schema
  `staging-seed.sql` is written against, deliberately pre-migration so the
  backfills have realistic data to chew on) and `LAST_APPLIED` (production's
  real head, read from `supabase_migrations.schema_migrations`, never from
  memory) — and prints `23 catch-up migrations replayed` then
  `THE DEPLOY: 1 migrations deployed`.
- **`20260810`'s allocation backfill replayed 183 receipts with 0 fils
  unplaced.**
- **35 verification checks pass**, including the four renames, the `fee_kind`
  mapping against production's real fee labels, "no payout has two bank
  movements", four on the grants behind the security fix below, and three on
  `20260819`'s count appliers: that all five exist, that **all five** are
  callable by a signed-in user, and that no caller-rights function in the whole
  schema calls one a session cannot execute.

  That last pair replaced a check that asserted the opposite — that the two
  internal helpers were *not* callable. That was never true in production and
  could not be: the appliers are caller-rights rather than `SECURITY DEFINER`,
  so Postgres checks `EXECUTE` on each nested call against the caller, and a
  revoke that actually bit would break every count approval. Supabase grants
  `EXECUTE` on every new `public` function to `anon`, `authenticated` and
  `service_role` by default privilege, so `REVOKE ... FROM PUBLIC` strips only
  the implicit grant. What keeps a worker from writing a plan past the status
  gate is RLS — owner/pos_manager policies with `USING` *and* `WITH CHECK` on
  `inventory_items`, `inventory_cost_history` and `inventory_usage`, and no
  worker policy at all. `supabase/dev-shim.sql` now reproduces those default
  privileges so the disposable cluster stops giving the opposite answer to
  production, and `supabase/tests/function_privileges.sql` drives a real
  approval and a real correction as role `authenticated` to prove the path.
- **Backup restores** with no errors and all 13 tables matching.
- **308 SQL cases in 22 files, 786 unit tests in 75 files**, typecheck clean,
  `next build` 92 pages.

**One security defect found in the rehearsal that you should know about before
you read the rest.** Four database views that exist to give workers a cost-free
view of stock were readable — and *writable* — by anyone holding the publishable
key, which is in the browser bundle of every deployment by design. No money was
exposed; the views carry no cost column, and that part was built correctly. But
on the rehearsal database, from a caller that had not signed in,
`UPDATE inventory_items_worker SET stock_base_qty = 0` set all 69 items' stock
to zero. It is a one-line-per-view fix (`20260818`), it is tested, and it ships
with the deployment window. The cause was a Supabase default that grants
everything on every new object and a later `GRANT SELECT` that added without
subtracting. Full account in `PRE-DEPLOYMENT-REVIEW.md` §3.

What the local cluster **cannot** prove, and what staging is for:

| Gap | Why | Closed by |
|---|---|---|
| The 1,000-row PostgREST cap | No PostgREST locally, so the cap does not exist and a query that would truncate returns everything | `scripts/staging.sh cap-check` |
| Real JWT authentication | RLS is driven by setting a claim, not by a signed token | Signing in as each role |
| What an unauthenticated request gets | No HTTP layer, so no PostgREST request arriving as `anon` | `scripts/staging.sh anon-probe` |
| The app end to end | No run of the actual Next.js app against a real Supabase | Steps 6–7 |
| Postgres 17.6 | Local is 16 | A staging project on 17.x |

---

## Step 1 — Create the staging project (5 minutes)

1. Go to **supabase.com/dashboard** and click **New project**.
2. **Organisation:** the same one as Rush OS, so billing and region match.
3. **Name:** `rush-os-staging`.
4. **Database password:** generate a strong one. **Save it in your password
   manager.** You will need it in step 3 and nowhere else.
5. **Region:** the same as production, so timings are comparable.
6. **Postgres version:** 17.x if offered a choice — production is 17.6.
7. Create it, and wait for it to finish provisioning.

> **Why a separate project and not a branch.** Supabase branching is tied to
> your production project and shares its settings. A separate project cannot
> reach production by accident, which is the property that matters here.

## Step 2 — Mark it as staging (1 minute)

In the staging project: **SQL Editor** → new query → run

```sql
ALTER DATABASE postgres SET rushos.staging = 'yes';
```

Every destructive command in `scripts/staging.sh` refuses to run without this
marker, and the seed file checks it independently. **Never run this on
production.** It is the one line that distinguishes the two databases to every
tool in this repo.

## Step 3 — Give me the connection strings

I need two values. **Neither is a service-role key and neither gives write
access to production.**

In the staging project, **Project Settings → Database → Connection string →
URI**:

```
postgresql://postgres:[YOUR-PASSWORD]@db.<ref>.supabase.co:5432/postgres
```

And **Project Settings → API**:
- **Project URL** — `https://<ref>.supabase.co`
- **anon public** key — the one safe to put in a browser

**How to hand them over.** Do **not** paste them into this chat. When you are
ready, say so and I will open a secure credential form for the staging host;
you type the value into the form and I never see it. If the form cannot be
shown in your app, put them in a file at
`/home/user/Rush-os/.env.staging.local` instead — that path is git-ignored,
and I will read it without echoing it.

**What I will never ask you for:**

| Never | Why |
|---|---|
| The production database password or connection string | I do not need it. The dump in step 4 is run by you |
| Any **service-role** key, for either project | It bypasses RLS entirely. Nothing here needs it |
| A Supabase **management / access token** | It can create and delete projects across your whole account |
| Your Supabase login or 2FA | Obviously |

If anything ever asks you for one of those on my behalf, the answer is no.

---

## Step 4 — Choose how staging gets its data

Two paths. **Path A is recommended.**

### Path A — restore a copy of production (recommended)

Real data, real volume, real edge cases — and it never leaves your Supabase
account or passes through me.

**You run these two commands**, on your own machine, with both connection
strings. The first is a read of production; the second writes only to staging.

```bash
supabase db dump --db-url "postgresql://postgres:PROD-PASSWORD@db.PROD-REF.supabase.co:5432/postgres" -f rush-prod.sql
```

```bash
psql "postgresql://postgres:STAGING-PASSWORD@db.STAGING-REF.supabase.co:5432/postgres" -f rush-prod.sql
```

Then **delete `rush-prod.sql`** when staging is up. It is your complete
financial history in a text file; it should not sit in a Downloads folder.

Then tell me, and I run:

```bash
scripts/staging.sh migrate --db-url "<staging URI>"
scripts/staging.sh verify  --db-url "<staging URI>"
```

**One caveat with Path A, and it matters:** the restored copy has real customer
and staff records in it. That is fine inside your own Supabase account, but it
means staging must not be shared with anyone you would not give production to.

### Path B — synthetic data at production scale

If you would rather production's numbers never be copied anywhere, I seed
staging from `supabase/staging-seed.sql`: production's row counts, date span
and channel mix, with every figure invented. It also deliberately reproduces
the pathologies, so the fixes are testable:

- packaging items costed at zero, and one item on `fixed` costing
- a zero-cost purchase awaiting review
- a large "Cash" expense that overdrew the register
- an approved cash-out with no movement behind it
- two genuine payouts sharing an amount and a date
- Beanz accruing at 10% while configured at 12.5%
- BenefitPay paying nothing after July
- 33 zero-count days, split 31 with no cash sales against 2 that took cash

```bash
scripts/staging.sh rehearse --db-url "<staging URI>"
```

**What Path B cannot test:** your actual data's actual oddities. If a real row
is malformed in a way I have not anticipated, only Path A finds it.

**My recommendation: Path A.** You have five months of real history, the
migrations have to survive it, and the whole point of a rehearsal is to meet the
surprises before production does.

---

## Step 5 — I run the migration and verification

No action from you. For the record, this is what happens:

```bash
scripts/staging.sh migrate --db-url "<staging URI>"   # the 23 migrations
scripts/staging.sh verify  --db-url "<staging URI>"   # 33 assertions
```

Then the two previews, both read-only:

```bash
scripts/staging.sh allocate-preview --db-url "<staging URI>"
scripts/staging.sh corrections      --db-url "<staging URI>"
```

And the two checks that need PostgREST — the ones the local harness cannot do:

```bash
scripts/staging.sh cap-check --rest-url "https://<ref>.supabase.co" --anon-key "<anon key>"
```

```bash
scripts/staging.sh anon-probe --rest-url "https://<ref>.supabase.co" --anon-key "<anon key>" --db-url "<staging URI>"
```

The second one is how the security fix gets confirmed at the layer the app
actually talks to. It tries the reads and the writes that should be refused, so
it insists on the staging marker from step 2 before it will run, and it re-reads
the row it aimed at afterwards to prove nothing moved. It is never pointed at
production.

I will bring you the output of all of it, including anything that fails.

## Step 6 — Create the three staging logins (5 minutes)

RLS is driven by a real signed-in user, so each role needs an account. In the
staging project, **Authentication → Users → Add user** (tick *Auto Confirm
User*), three times:

| Email | Password | Role |
|---|---|---|
| `owner@staging.rush` | your choice | owner |
| `worker@staging.rush` | your choice | worker |
| `pos@staging.rush` | your choice | pos_manager |

Then in **SQL Editor**, set the roles:

```sql
UPDATE profiles SET role = 'owner'       WHERE id = (SELECT id FROM auth.users WHERE email = 'owner@staging.rush');
UPDATE profiles SET role = 'worker'      WHERE id = (SELECT id FROM auth.users WHERE email = 'worker@staging.rush');
UPDATE profiles SET role = 'pos_manager' WHERE id = (SELECT id FROM auth.users WHERE email = 'pos@staging.rush');
SELECT u.email, p.role FROM profiles p JOIN auth.users u ON u.id = p.id ORDER BY p.role;
```

That last line should list all three. If a `profiles` row is missing, the
sign-up trigger did not fire; tell me and I will insert it.

## Step 7 — Your staging preview, to click around in

You asked to test the application personally. There are two ways, and **the
first is better** because it is a real URL you can open on your phone.

### Option 1 — a Vercel preview deployment (recommended)

A branch deployment of `claude/sharp-brown-1s3zrd` pointed at staging. It gets
its own URL, it does not touch your production deployment, and it stays up.

**In the Vercel dashboard** for the Rush OS project:

1. **Settings → Environments** (or **Environment Variables**) → add, scoped to
   **Preview** only, never Production:
   - `NEXT_PUBLIC_SUPABASE_URL` = `https://<staging-ref>.supabase.co`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY` = the staging **anon** key
2. **Deployments** → find the newest build of `claude/sharp-brown-1s3zrd` →
   **Redeploy**, so it picks up those variables.
3. Open the preview URL and sign in as each of the three accounts.

**Check that the environment variables are scoped to Preview.** If they land on
Production, your live app starts reading staging. That is the one dangerous
step in this document, which is why it is yours and not mine.

### Option 2 — run it on your own machine

```bash
git fetch origin claude/sharp-brown-1s3zrd && git checkout claude/sharp-brown-1s3zrd
npm install
```

Create `.env.local`:

```bash
NEXT_PUBLIC_SUPABASE_URL=https://<staging-ref>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<staging anon key>
```

```bash
npm run build && npm start
```

Then open `http://localhost:3000`. The build will refuse to start without those
two variables — that is the env validator doing its job, not a fault.

### A note on the three logins and the security fix

After `20260818` the four worker views are readable only by a signed-in
account. Nothing in the app changes, because every page that uses them runs as
a signed-in user — but if you test by hitting the REST API directly with just
the anon key and no login, those views will now correctly return nothing.

---

## Step 8 — What to actually click, by role

Not an exhaustive list — the things most likely to be wrong.

### As the owner

| Page | What to look for |
|---|---|
| **Profit** | A **loss**, not a profit. On real data for 1 Aug – 3 Dec it must read **−749.464 BHD**. If it says +638.472, pagination is not working |
| **Profit → Month by month** | Break-even must be **larger** than the revenue on a loss-making month. A part-month says "N days so far" and is not compared to the previous month |
| **Profit → costing basis toggle** | Switch Actual / Fixed. The variance line must equal the difference in net profit exactly |
| **Money → Overview** | "Still owed" should be around **767.663 BHD**, not 5,520.729. If it still reads five thousand, the allocation backfill did not run |
| **Money → Cash Log** | Try to delete a movement that came from a closing. It must refuse and name the record that posted it |
| **Money → Money Out** | Edit an expense and change the method from Cash to Bank transfer. The register and bank must both move, and the expense must keep its id |
| **Delivery → Settlement** | A payout should show the days it retired |
| **Inventory → an item** | The cost breakdown's running average must reconcile down the column |
| **Inventory → Insights** | Overstocked and not-moving panels. Cover over two years reads "over 2 years", not "10 years 6 months" |
| **Losses** | Reclassify part of a waste row as "used". Net profit must not change |
| **Alerts** | Expiring and Not-moving sections must both render |
| **Inventory Count** | Open an approved count, exclude one line, check the other lines' reconciliation is untouched |

### As the POS manager

The point is what is **not** reachable. Try each of these by typing the URL,
not just by looking for a nav link:

| URL | Expected |
|---|---|
| `/pos-manager` | works |
| `/pos-manager/inventory` | works, with costs |
| `/pos-manager/products` | works, with cost and margin |
| `/owner/money` | **refused** |
| `/owner/profit` | **refused** |
| `/owner/closing` | **refused** |

### As the worker

| Page | What to look for |
|---|---|
| `/worker/closing` | Complete a day **with** a cash count, then another **without** one. The second must save, and show no variance |
| `/worker/inventory` | Quantities but **no costs anywhere** |
| `/worker/receive` | Submit a purchase. Try a zero cost — it must be refused |
| `/worker/complimentary` | Log one, then delete it while still pending |
| `/worker/cash-out` | Submit a withdrawal |
| `/owner/profit` | **refused** |
| `/owner/money` | **refused** |

If a worker can see a single money figure anywhere, stop and tell me.

---

## Step 9 — The deployment rehearsal

Once staging looks right, we rehearse the real thing on staging so production is
not a first run:

1. `scripts/staging.sh backup-restore --db-url "<staging URI>"` — dump, restore
   into a scratch database, compare every table's row count. Proves the backup
   you will take before production is actually restorable. The dump is deleted
   once it has verified, because on a staging project restored from production
   it is your whole financial history sitting in a temp file. The backup you
   keep before the production migration is step 2 of §7 in
   `PRE-DEPLOYMENT-REVIEW.md`, taken deliberately and stored where you choose.
2. Reset staging to production's schema and run `rehearse` again, timing it, so
   we know how long the real maintenance window needs to be.
3. Only then do I bring you the production plan for approval.

---

## About the migration count: 24, not 20

You approved twenty. Four more now sit after them, added by the review, the
rehearsal and the count-atomicity work, each because something you asked for
turned it up. **None changes a financial figure.**

| Migration | Why it exists |
|---|---|
| `20260816_allocation_backfill` | A previewable, re-runnable allocation pass, with a runtime assertion that the cash ledger does not move. This came straight from your "ensure it does not create duplicate bank movements" — `20260810` already does the allocating, and this is what lets us *see* what it did |
| `20260817_definer_search_path` | A privilege escalation in the two functions every permission rule in the database is written in terms of. A signed-in worker could have made themselves the owner |
| `20260818_worker_view_grants` | The one described at the top: four views readable and writable without signing in |
| `20260819_atomic_count_approval` | Approving, reverting and correcting an inventory count each in ONE transaction. From your "a failed approval must not leave partially adjusted inventory, inconsistent ledgers or duplicate adjustments on retry". It changes how the same arithmetic is *written*, not what it computes |

If you would rather hold the two security fixes back and ship only the twenty,
say so and I will separate them — but I would advise against it for `20260818`,
since the current state is a publicly writable stock ledger.

**`20260819` cannot be held back separately.** It is the only one of the four
the branch's code *requires*: count approval and count correction call its
functions, so deploying the code without the migration breaks approving a count
outright. It is purely additive — three granted functions, two internal ones, no
rename, no backfill, nothing destructive — so applying it ahead of the code is
harmless; the reverse is not. In practice this changes nothing, because the four
renames already force code and migrations into the same window.

## What I will not do without you saying so, in writing, separately

- Apply any migration to production
- Change any production record
- Merge this branch
- Deploy anything
- Run any Part A historical correction
- Reclassify the Talabat charge

The last one deserves repeating, because you were right to flag it: Talabat
already accrues **264,856 fils** of per-order commission, verified to the fil.
A 25 BHD monthly subscription over the same window is **100,000–125,000**. The
recorded charge is **180,000**. So 55,000–80,000 of it is something else, and
retyping the row whole would overstate the subscription and understate profit by
up to 80 BHD. It needs **splitting against Talabat's statements**, not
reclassifying. Staging is where we rehearse the split.

---

## If something goes wrong

- **A migration fails on staging.** Good — that is the whole point. Send me the
  error. Nothing is at risk.
- **You pasted a credential into the chat by accident.** Rotate it: Supabase
  dashboard → Project Settings → Database → **Reset database password**, or API
  → **Rotate anon key**. Then tell me and we start that step again.
- **The Vercel variables landed on Production.** Remove them immediately and
  redeploy production. Your live app will have been reading staging in the
  meantime; no production data is changed by reads, but workers may have seen
  staging's numbers.
- **You want to stop.** Nothing is committed to production at any point in this
  document. Deleting the staging project undoes all of it.
