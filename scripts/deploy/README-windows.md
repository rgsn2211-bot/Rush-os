# Applying migration 20260819 from Windows PowerShell

For a machine with **PostgreSQL 17** client tools (`psql`, `pg_dump`,
`pg_restore`) on `PATH`. Nothing here needs the Supabase CLI.

Run the steps in order. **Stop at the first one that does not match its
expected output** and report it rather than continuing.

## The connection

Use the **session pooler**, which is the connection verified in the previous
deployment:

| | |
|---|---|
| `PGHOST` | `aws-1-ap-south-1.pooler.supabase.com` |
| `PGPORT` | `5432` |
| `PGUSER` | `postgres.jvxrygtwbupkpdhhwzpe` |
| `PGDATABASE` | `postgres` |
| `PGSSLMODE` | `require` |

**Do not substitute the direct database connection** (`db.<ref>.supabase.co`).
This is the connection that has been proven to work from this machine; the
direct host is not reachable on every network and swapping it in mid-deployment
is not something to discover at step 5.

Two things that would otherwise cost a failed attempt:

- The pooler port here is **5432**, the *session* pooler. Never **6543**, the
  transaction pooler: it supports neither `--single-transaction` nor `pg_dump`,
  and step 5 depends on the whole migration being one transaction.
- **Match major versions.** Production is PostgreSQL 17.x, so use the
  PostgreSQL 17 `pg_dump`. An older one against a 17 server refuses to run.

---

## 0 — Get the branch

```powershell
cd C:\path\to\Rush-os; git fetch origin claude/modest-einstein-2pusn2; git checkout claude/modest-einstein-2pusn2; git pull
```

## 1 — Set the connection

```powershell
$env:PGHOST="aws-1-ap-south-1.pooler.supabase.com"; $env:PGPORT="5432"; $env:PGUSER="postgres.jvxrygtwbupkpdhhwzpe"; $env:PGDATABASE="postgres"; $env:PGSSLMODE="require"
```

The password is read from a masked prompt into the session, so it never appears
in a command, in your history, or on screen:

```powershell
$sec = Read-Host "PRODUCTION database password" -AsSecureString; $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)); $prodPw = $env:PGPASSWORD
```

Confirm production is where it should be — ledger head **20260818**, and the
three count functions **absent**:

```powershell
psql -c "SELECT max(version) AS ledger_head FROM supabase_migrations.schema_migrations" -c "SELECT count(*) AS appliers_present FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN ('apply_count_approval','apply_count_edit','revert_count_stock')"
```

Expect `ledger_head = 20260818` and `appliers_present = 0`.

---

## 2 — Fresh backup

Put the app into maintenance first, and check nobody is mid-EOD or mid-count.

```powershell
$stamp = Get-Date -Format "yyyyMMdd-HHmm"; pg_dump --format=custom --no-owner --no-privileges --file="rush-prod-$stamp.dump"; "pg_dump exit: $LASTEXITCODE"
```

**`pg_dump exit: 0` or stop here.** Then confirm the archive is readable:

```powershell
pg_restore --list "rush-prod-$stamp.dump" | Measure-Object -Line
```

Capture production's own verification output, which step 3 compares against:

```powershell
psql -q --set=ON_ERROR_STOP=1 -f scripts\deploy\verify-restore.sql > verify-prod.txt; "psql exit: $LASTEXITCODE"; Select-String -Path verify-prod.txt -Pattern "VERIFY_COMPLETE"
```

**Both the exit code `0` and the `VERIFY_COMPLETE = 1` line are required.**

---

## 3 — Prove the backup restores

A file that lists is not yet a backup. This restores it and then *proves* the
restore is complete. Switch the password to your **local** server for this step:

```powershell
$lsec = Read-Host "LOCAL postgres password" -AsSecureString; $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($lsec)); $local = "postgresql://postgres@localhost:5432/rush_restore_check?sslmode=disable"
```

```powershell
psql "postgresql://postgres@localhost:5432/postgres?sslmode=disable" -c "DROP DATABASE IF EXISTS rush_restore_check" -c "CREATE DATABASE rush_restore_check"
```

```powershell
pg_restore -d $local --no-owner --no-privileges "rush-prod-$stamp.dump" 2>&1 | Tee-Object -FilePath "restore-$stamp.log"; "pg_restore exit: $LASTEXITCODE"
```

### 3a — Gate: no restore error touched the application schema

`pg_restore` continues past errors by design, so its exit code alone is not the
answer. Errors about Supabase-only roles, extensions and the `auth`, `storage`
and `graphql` schemas are genuinely inapplicable to a vanilla local server.
**An error naming `public` is not.** This prints every error that does:

```powershell
$bad = Select-String -Path "restore-$stamp.log" -Pattern "error" | Where-Object { $_.Line -match "public" }; if ($bad) { "FAIL - restore errors in the application schema:"; $bad.Line } else { "PASS - no restore error named public" }
```

**Anything but `PASS` stops the deployment.** Do not read past this because the
row counts later agree — a table can restore empty, or as a shell with its
money column missing, and still leave most counts matching.

### 3b — Gate: the restored database is structurally complete

```powershell
psql $local -q --set=ON_ERROR_STOP=1 -f scripts\deploy\verify-restore.sql > verify-restored.txt; "psql exit: $LASTEXITCODE"
```

The script raises and exits non-zero if **any** required table is missing or
**any** financially load-bearing column is absent, naming what is gone. It does
not infer health from row counts.

### 3c — Gate: both files completed, then compare

```powershell
if ((Select-String -Path verify-prod.txt -Pattern "VERIFY_COMPLETE" -Quiet) -and (Select-String -Path verify-restored.txt -Pattern "VERIFY_COMPLETE" -Quiet)) { "both runs completed"; Compare-Object (Get-Content verify-prod.txt) (Get-Content verify-restored.txt) } else { "FAIL - a verification run did not finish; do not compare" }
```

The sentinel check comes first on purpose: a run that died part-way writes an
empty file, and two empty files compare equal. **A silent `Compare-Object` only
means a pass once both files are confirmed complete.**

The comparison covers row counts, column counts *and* the sum of every money
column — so a restore that brought the right number of rows with a wrong value
in them fails here rather than passing.

Switch back to production, and drop the check database when you are done:

```powershell
psql "postgresql://postgres@localhost:5432/postgres?sslmode=disable" -c "DROP DATABASE IF EXISTS rush_restore_check"; $env:PGPASSWORD = $prodPw
```

---

## 4 — Financial baseline, before

```powershell
psql -f supabase\post-migration-figures.sql > baseline-before.txt; "psql exit: $LASTEXITCODE"
```

The script defaults to the audited window, 2026-08-01 to 2026-12-03 — no
arguments needed. Check the net profit line against the figure in your own
audit records before going on:

```powershell
Select-String -Path baseline-before.txt -Pattern "NET_PROFIT"
```

Keep `baseline-before.txt`; step 7 diffs against it.

---

## 5 — Apply only migration 20260819

One psql call, one transaction: the migration and its ledger row land together
or not at all. `--single-transaction` wraps every `-f` and `-c` in order.

```powershell
psql --set=ON_ERROR_STOP=1 --single-transaction -f supabase\migrations\20260819_atomic_count_approval.sql -c "INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('20260819','atomic_count_approval')"
```

Expect `CREATE FUNCTION` / `COMMENT` / `GRANT` / `REVOKE` lines and a final
`INSERT 0 1`, with no `ERROR`. If anything errors the whole thing rolled back
and production is untouched — report the error and stop.

---

## 6 — Verify the five functions and their permissions

```powershell
psql --set=ON_ERROR_STOP=1 -f scripts\deploy\verify-functions.sql
```

Expected, exactly:

```
apply_count_approval = t
apply_count_edit = t
apply_count_plan_lines = t
check_count_guard = t
revert_count_stock = t
appliers_found = 5
ledger_head = 20260819
unreachable_nested_calls = 0
```

**All five must read `t`, helpers included.** The entry points are not
`SECURITY DEFINER`, so Postgres checks `EXECUTE` on each nested call against the
caller; a single `f` means every count approval would fail with "permission
denied for function". RLS, not the grant, is what keeps a worker out.

---

## 7 — Financial baseline, after, and the comparison

```powershell
psql -f supabase\post-migration-figures.sql > baseline-after.txt; Compare-Object (Get-Content baseline-before.txt) (Get-Content baseline-after.txt)
```

**No output means no financial figure moved**, which is the pass. The migration
creates functions and touches no data, so there is nothing legitimate for it to
change. Any difference at all: stop and report it before deploying.

---

## 8 — Hand back

Paste the output of steps 5, 6 and 7. Then PR #20 gets merged and Vercel
deploys the new code, in that order.

Leave the app in maintenance until the deployment is live and verified.

---

## Afterwards — clear the passwords

```powershell
Remove-Item Env:PGPASSWORD; Remove-Variable prodPw, local -ErrorAction SilentlyContinue
```

Keep `rush-prod-$stamp.dump`, `baseline-before.txt` and `verify-prod.txt` until
a clean month-end has closed. They hold real financial figures, so keep them
somewhere deliberate rather than in Downloads, and **never inside the
repository** — it is a public-facing branch and these files are deliberately
not tracked.

## If step 6 or 7 fails

Rollback for this migration is cheap, because it creates nothing but functions:

```powershell
psql --set=ON_ERROR_STOP=1 --single-transaction -c "DROP FUNCTION IF EXISTS public.apply_count_edit(uuid,uuid,text,date,jsonb,jsonb,jsonb,text,text,boolean)" -c "DROP FUNCTION IF EXISTS public.apply_count_approval(uuid,uuid,jsonb,jsonb,text,text)" -c "DROP FUNCTION IF EXISTS public.revert_count_stock(uuid)" -c "DROP FUNCTION IF EXISTS public.apply_count_plan_lines(uuid,jsonb)" -c "DROP FUNCTION IF EXISTS public.check_count_guard(uuid[],jsonb)" -c "DELETE FROM supabase_migrations.schema_migrations WHERE version='20260819'"
```

The old code never calls them, so this is a complete reversal and loses
nothing. Re-applying later is idempotent — every statement in the migration is
`CREATE OR REPLACE`. The full restore path is in
`docs/audit/FINAL-REGRESSION-AND-DEPLOYMENT.md`, stage 5C, and is only for a
case where financial data is actually wrong.
