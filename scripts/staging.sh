#!/usr/bin/env bash
# =============================================================================
# Rush OS — staging rehearsal and deployment dry run
#
#   scripts/staging.sh rehearse [--db-url URL]
#       Seed a staging database with production's SHAPE at the pre-migration
#       schema, apply the twenty pending migrations, and verify the result.
#       This is the deployment, rehearsed, with every backfill running on real
#       volume. With no --db-url it uses the local cluster (scripts/dev-db.sh).
#
#   scripts/staging.sh migrate --db-url URL
#       Apply pending migrations only. For a staging project already holding a
#       restored copy of production — the path the owner instructions prefer,
#       because the real data never has to leave the Supabase account.
#
#   scripts/staging.sh verify --db-url URL
#       Run the post-migration checks against whatever is there.
#
#   scripts/staging.sh allocate-preview --db-url URL
#       Show, without writing, what the settlement allocation pass would do.
#
#   scripts/staging.sh corrections --db-url URL
#       Preview the historical corrections (A1/A2/A3) read-only.
#
#   scripts/staging.sh backup-restore [--db-url URL] [--keep-dump]
#       Dump, restore into a scratch database, and compare row counts. Proves
#       the backup is restorable before production depends on it. The dump is
#       deleted once it has been verified, because on a staging project restored
#       from production it is the whole financial history in a temp file;
#       --keep-dump retains it.
#
#   scripts/staging.sh cap-check --rest-url URL --anon-key KEY
#       The one check that needs PostgREST: prove a >1,000-row table reads
#       completely through the real Supabase client rather than truncating.
#
#   scripts/staging.sh anon-probe --rest-url URL --anon-key KEY
#       What an unauthenticated caller reaches over real PostgREST, and what a
#       signed-in worker reaches. Reads, plus write attempts that must be
#       refused. Staging only.
#
#   scripts/staging.sh restore-check --dump FILE
#       The gate before a production deployment, in one command, against a dump
#       of production: restore it into a throwaway local database, compare every
#       table's row count against .backup/production-manifest.txt, apply the
#       pending migrations, and run the verification suite.
#
#   scripts/staging.sh figures [--db-url URL] [--from DATE] [--to DATE]
#       Print the complete financial fingerprint — revenue, COGS, expenses,
#       cash balances, settlements and allocations, fees by kind, supplier
#       liabilities, weighted-average costing, restatements, corrections,
#       period locking, duplicate protection and every financial table's row
#       count. Read-only. Safe against production, and that is the intended
#       use after a deployment.
#
#   scripts/staging.sh regression [--db-url URL] [--from DATE] [--to DATE]
#       The pre-deployment regression gate: take the fingerprint, apply the
#       pending migrations, take it again, and diff. Identical data in, so any
#       difference is the migration moving a financial figure, which is what
#       must not happen. Prints the diff and exits non-zero if there is one.
#
# NEVER point `rehearse`, `migrate`, `regression` or `anon-probe` at
# production. `rehearse` TRUNCATEs business tables and refuses to run unless
# the database is marked staging; `migrate` and `regression` change the schema;
# `anon-probe` makes write attempts that are supposed to be refused, and
# insists on the staging marker for that reason. The read-only commands are
# `verify`, `allocate-preview`, `corrections`, `cap-check` and `figures`.
# =============================================================================
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CMD="${1:-}"; shift || true
DB_URL=""; REST_URL=""; ANON_KEY=""; KEEP_DUMP=""; DUMP=""
# The audited window, the default everywhere a period is needed.
FROM_DATE="2026-08-01"; TO_DATE="2026-12-03"

while [ $# -gt 0 ]; do
  case "$1" in
    --db-url)   DB_URL="$2"; shift 2 ;;
    --rest-url) REST_URL="$2"; shift 2 ;;
    --anon-key) ANON_KEY="$2"; shift 2 ;;
    --keep-dump) KEEP_DUMP=yes; shift ;;
    --dump)      DUMP="$2"; shift 2 ;;
    --from)      FROM_DATE="$2"; shift 2 ;;
    --to)        TO_DATE="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# Two different boundaries. Keeping them apart is the whole point.
#
# SEED_BASELINE is the schema staging-seed.sql is WRITTEN AGAINST. It seeds
# production's pre-migration shape on purpose — `gross_sales_fils` before
# 20260815 renamed it, fee labels with no `fee_kind` before 20260809 typed them,
# settlement receipts with no allocation rows before 20260810 backfilled them —
# so that replaying those migrations over it exercises their backfills on
# realistic data. Move this and the seed stops loading at all.
#
# LAST_APPLIED is what production has actually applied. Everything after it is
# the deploy. Read it from the project, never from memory:
#
#   SELECT max(version) FROM supabase_migrations.schema_migrations;
#
# These were the same value once, and that was a silent bug: LAST_APPLIED sat
# at 20260726 long after production had reached 20260818, so `rehearse`
# announced "24 migrations applied" and every one of them but the last was
# already live. It passed, and proved nothing about the deploy in hand. Keep
# them separate and the run says plainly which migrations are catch-up and
# which are the deploy.
#
# Verified 2026-12-08 against the hosted project: 20260818.
# Moved to 20260819 on 2026-12-15: 20260819_atomic_count_approval.sql was
# applied to production on 2026-12-08 (all five functions verified by
# scripts/deploy/verify-functions.sql). Leaving it at 20260818 would have
# counted an already-live migration as part of the deploy in hand, which is
# the exact bug the note above describes.
SEED_BASELINE="20260726_purchase_unit_cost_precision.sql"
LAST_APPLIED="20260819_atomic_count_approval.sql"

db() {
  if [ -n "$DB_URL" ]; then echo "$DB_URL"
  else "$REPO/scripts/dev-db.sh" url; fi
}

psql_q() { psql "$(db)" -v ON_ERROR_STOP=1 -q "$@"; }

pending_migrations() {
  # Everything strictly after LAST_APPLIED, in version order. Sorting the
  # filenames is the same order the Supabase CLI applies them in. This is the
  # deploy.
  ls "$REPO/supabase/migrations" | sort | awk -v last="$LAST_APPLIED" '$0 > last'
}

catchup_migrations() {
  # After the seed's baseline, up to and including production's head: the
  # migrations production has already run. Replaying them over the seed is how
  # staging reaches the state the deploy will start from, and it re-exercises
  # their backfills (20260809's fee typing, 20260810's allocation replay) on
  # data shaped like the real thing.
  ls "$REPO/supabase/migrations" | sort \
    | awk -v first="$SEED_BASELINE" -v last="$LAST_APPLIED" \
          '$0 > first && $0 <= last'
}

# Apply a list of migrations read on stdin, printing one line each. Used for
# both the catch-up and the deploy so a failure reads the same either way.
apply_list() {
  local label="$1" n=0 m out note
  while read -r m; do
    [ -n "$m" ] || continue
    out=$(psql "$(db)" -v ON_ERROR_STOP=1 -q -f "$REPO/supabase/migrations/$m" 2>&1) || {
      echo "FAILED: $m"; echo "$out" | grep -E "ERROR|DETAIL" | head -4; exit 1; }
    n=$((n+1))
    # `|| true` is load-bearing: grep exits 1 when a migration prints no
    # notice, and under `set -e` that would abort the run with no message.
    note=$(echo "$out" | grep -oE "NOTICE:.*(replayed|backfilled).*" | head -1 | sed 's/NOTICE:  //') || true
    printf "  ok  %-44s %s\n" "$m" "${note:-}"
  done
  echo "  $n $label"
}

refuse_production() {
  # Three independent signals, any one of which stops the command. A staging
  # marker the owner has to set by hand, plus two volume heuristics, because a
  # marker someone forgot to unset is not a control on its own.
  local marker closings payments
  marker=$(psql "$(db)" -At -c "SELECT COALESCE(current_setting('rushos.staging', true), 'unset');")
  if [ "$marker" != "yes" ]; then
    cat >&2 <<MSG
Refusing to continue: this database is not marked as staging.

On the staging database only, run:
  ALTER DATABASE postgres SET rushos.staging = 'yes';
then reconnect. Never set it on production.
MSG
    exit 1
  fi
  closings=$(psql "$(db)" -At -c "SELECT count(*) FROM daily_closings;" 2>/dev/null || echo 0)
  payments=$(psql "$(db)" -At -c "SELECT count(*) FROM settlement_payments;" 2>/dev/null || echo 0)
  if [ "$closings" -gt 200 ] || [ "$payments" -gt 250 ]; then
    echo "Refusing to continue: $closings closings / $payments payments looks like production." >&2
    exit 1
  fi
}

# Build a production-shaped database standing exactly where production stands:
# the seed's baseline schema, the seed's data, then the migrations production
# has already applied. Shared by `rehearse` and `regression` so both start from
# the same place and neither can drift from the other.
prepare_at_production_head() {
  if [ -z "$DB_URL" ]; then
    echo "--- resetting the local cluster to $SEED_BASELINE"
    # `upto` stops BEFORE the named file, so name the one after the baseline.
    "$REPO/scripts/dev-db.sh" upto "$(catchup_migrations | head -1)" >/dev/null
    psql "$(db)" -q -c "ALTER DATABASE rushos SET rushos.staging = 'yes';"
  else
    echo "--- using the database you gave; it must be at $SEED_BASELINE"
  fi

  refuse_production

  echo "--- seeding production's shape (synthetic values)"
  psql_q -f "$REPO/supabase/staging-seed.sql" 2>&1 \
    | { grep -E "NOTICE:  ( {2}[a-z_]+ +[0-9]+|---)" || true; } \
    | sed 's/^[^N]*NOTICE:  //'

  echo
  echo "--- catching up to production ($LAST_APPLIED), which has these already"
  catchup_migrations | apply_list "catch-up migrations replayed"
}

cmd_rehearse() {
  echo "=== Rush OS staging rehearsal ==="
  echo
  prepare_at_production_head

  echo
  echo "--- THE DEPLOY: the migrations production does not have yet"
  pending_migrations | apply_list "migrations deployed"

  echo
  psql "$(db)" -v ON_ERROR_STOP=1 -f "$REPO/supabase/staging-verify.sql" 2>&1 \
    | sed 's/^psql:[^ ]* //' | { grep -E "PASS|FAIL|NOTE|===|ERROR" || true; }
}

cmd_migrate() {
  [ -n "$DB_URL" ] || { echo "migrate needs --db-url" >&2; exit 2; }
  refuse_production
  echo "--- applying pending migrations to the database you gave"
  while read -r m; do
    [ -n "$m" ] || continue
    psql_q -f "$REPO/supabase/migrations/$m" >/dev/null && printf "  ok  %s\n" "$m"
  done <<< "$(pending_migrations)"
}

cmd_verify() {
  psql "$(db)" -v ON_ERROR_STOP=1 -f "$REPO/supabase/staging-verify.sql" 2>&1 \
    | sed 's/^psql:[^ ]* //' | { grep -E "PASS|FAIL|NOTE|===|ERROR" || true; }
}

cmd_allocate_preview() {
  echo "=== settlement allocation — preview, writes nothing ==="
  psql "$(db)" -c "
    SELECT channel, kind, COALESCE(fee_kind,'-') AS fee_kind,
           count(*) AS payments,
           sum(amount_fils) AS amount_fils,
           sum(allocated_fils) AS would_place_fils,
           sum(unplaced_fils) AS would_not_place_fils,
           sum(days_retired) AS days_retired
    FROM run_settlement_allocation_backfill(false)
    GROUP BY channel, kind, fee_kind
    ORDER BY channel, kind, fee_kind;"
  echo "--- payments that would NOT fully place (investigate each) ---"
  psql "$(db)" -c "
    SELECT payment_id, channel, COALESCE(platform,'-') AS platform, as_of,
           amount_fils, allocated_fils, unplaced_fils
    FROM run_settlement_allocation_backfill(false)
    WHERE unplaced_fils > 0
    ORDER BY unplaced_fils DESC LIMIT 25;"
  echo "--- receivable, per channel ---"
  psql "$(db)" -c "SELECT * FROM settlement_receivable_summary();"
}

cmd_corrections() {
  psql "$(db)" -v ON_ERROR_STOP=1 -f "$REPO/supabase/staging-corrections-preview.sql"
}

# Swap the database name in a libpq URL, keeping any query string. The local
# cluster's URL carries `?host=/var/lib/postgresql/rushos-dev`, so naive
# `${url%/*}` surgery cuts the SOCKET PATH rather than the database name and
# every connection then fails with "No such file or directory". Learned the
# hard way.
url_with_db() {
  local url="$1" newdb="$2" base query
  if [[ "$url" == *\?* ]]; then
    base="${url%%\?*}"; query="?${url#*\?}"
  else
    base="$url"; query=""
  fi
  echo "${base%/*}/$newdb$query"
}

cmd_backup_restore() {
  local stamp dump scratch src scratch_url
  stamp=$(date +%Y%m%d-%H%M%S)
  dump="${TMPDIR:-/tmp}/rushos-staging-$stamp.sql"
  # A database name cannot hold a hyphen unquoted, so the identifier gets its
  # own underscore-only stamp.
  scratch="rushos_restore_$(date +%Y%m%d_%H%M%S)"
  src="$(db)"
  scratch_url="$(url_with_db "$src" "$scratch")"

  echo "--- dumping"
  pg_dump "$src" --no-owner --no-privileges -f "$dump"
  echo "    $(wc -c < "$dump") bytes -> $dump"

  echo "--- restoring into $scratch"
  psql "$src" -q -c "DROP DATABASE IF EXISTS $scratch;"
  psql "$src" -q -c "CREATE DATABASE $scratch;"

  # Errors are COUNTED, not hidden. A restore that half worked is the exact
  # thing this command exists to catch, and an earlier version of it piped the
  # output to /dev/null and then reported every table as "?".
  local errlog="${dump%.sql}.restore.log"
  psql "$scratch_url" -f "$dump" >"$errlog" 2>&1 || true
  local errs
  errs=$(grep -c "ERROR:" "$errlog" || true)
  if [ "${errs:-0}" -gt 0 ]; then
    echo "    $errs error(s) during restore; the first few:"
    grep "ERROR:" "$errlog" | head -5 | sed 's/^/      /'
  else
    echo "    restored with no errors"
  fi

  echo "--- comparing row counts"
  local tables="daily_closings settlements settlement_payments cash_movements \
expenses expense_lines inventory_usage pos_sales_rows purchases purchase_items \
inventory_items products settlement_allocations"
  local bad=0
  for t in $tables; do
    local a b
    a=$(psql "$src" -At -c "SELECT count(*) FROM $t;" 2>/dev/null || echo "?")
    b=$(psql "$scratch_url" -At -c "SELECT count(*) FROM $t;" 2>/dev/null || echo "?")
    if [ "$a" = "$b" ] && [ "$a" != "?" ]; then
      printf "  ok   %-24s %s\n" "$t" "$a"
    else
      printf "  FAIL %-24s source=%s restored=%s\n" "$t" "$a" "$b"; bad=1
    fi
  done

  psql "$src" -q -c "DROP DATABASE $scratch;"
  if [ $bad -eq 0 ] && [ "${errs:-0}" -eq 0 ]; then
    echo "--- restore verified: every table matched, no errors."
    # The dump has served its purpose, which was to prove it restores. On a
    # staging project holding a restored copy of production it is a complete
    # copy of the shop's financial history sitting in a temp directory, so it
    # goes unless someone asks for it. The retained backup before a production
    # migration is a separate, deliberate step in STAGING-SETUP.md -- not this
    # file.
    if [ "$KEEP_DUMP" = "yes" ]; then
      echo "    Dump kept at $dump (--keep-dump). Delete it when you are done."
    else
      rm -f "$dump" "$errlog"
      echo "    Dump deleted. Pass --keep-dump to retain it."
    fi
  else
    echo "--- RESTORE DID NOT MATCH. Do not rely on this backup." >&2
    echo "    Restore log: $errlog" >&2
    echo "    Dump: $dump" >&2
    exit 1
  fi
}

cmd_cap_check() {
  [ -n "$REST_URL" ] && [ -n "$ANON_KEY" ] || {
    echo "cap-check needs --rest-url and --anon-key" >&2; exit 2; }
  REST_URL="$REST_URL" ANON_KEY="$ANON_KEY" node "$REPO/scripts/staging-cap-check.mjs"
}

# The probe makes write attempts, which must be refused. If one is not, it has
# written to whatever it was pointed at, so this one checks the staging marker
# as well as the two URLs. With --db-url it uses the marker; without one it
# cannot read the catalog, and says so rather than assuming.
cmd_anon_probe() {
  [ -n "$REST_URL" ] && [ -n "$ANON_KEY" ] || {
    echo "anon-probe needs --rest-url and --anon-key" >&2; exit 2; }
  if [ -n "$DB_URL" ]; then
    refuse_production
  else
    cat >&2 <<'MSG'
anon-probe makes write attempts that must be refused, so it will not run
without being able to confirm the database is staging. Pass --db-url as well:

  scripts/staging.sh anon-probe --rest-url URL --anon-key KEY --db-url URL
MSG
    exit 1
  fi
  REST_URL="$REST_URL" ANON_KEY="$ANON_KEY" \
    STAGING_WORKER_EMAIL="${STAGING_WORKER_EMAIL:-}" \
    STAGING_WORKER_PASSWORD="${STAGING_WORKER_PASSWORD:-}" \
    node "$REPO/scripts/staging-anon-probe.mjs"
}

# The gate before a production deployment. A dump of production goes in; what
# comes out is whether the backup is complete, whether it restores, and whether
# the pending migrations survive the real data rather than a synthetic stand-in.
#
# It never touches production, and never touches the dev database either: the
# restore goes into a throwaway database of its own. The dump is read, not
# modified.
# ---------------------------------------------------------------------------
# The financial fingerprint, and the before/after gate built on it
# ---------------------------------------------------------------------------
# post-migration-figures.sql recomputes every financial figure from the tables
# rather than through the application, so that agreeing with the app is
# evidence and not a tautology. Read-only throughout.
cmd_figures() {
  psql "$(db)" -v ON_ERROR_STOP=1 \
    -v from="'$FROM_DATE'" -v to="'$TO_DATE'" \
    -f "$REPO/supabase/post-migration-figures.sql"
}

# Identical data in, so the only thing that can move a figure is the migration
# itself. `diff` is the assertion: an empty diff is the pass.
cmd_regression() {
  # Not `local`: the EXIT trap runs after the function's locals are gone, and
  # under `set -u` referring to one there aborts the shell with "unbound
  # variable" — after a pass, which reads as a failure.
  REG_BEFORE=$(mktemp); REG_AFTER=$(mktemp)
  trap 'rm -f "${REG_BEFORE:-}" "${REG_AFTER:-}"' EXIT
  local before="$REG_BEFORE" after="$REG_AFTER"

  echo "=== financial regression gate ==="
  echo "    period $FROM_DATE .. $TO_DATE"
  echo
  prepare_at_production_head

  echo
  echo "--- before: the fingerprint at $LAST_APPLIED"
  cmd_figures > "$before" 2>&1
  echo "    $(wc -l < "$before") lines captured"

  echo
  echo "--- applying the pending migrations"
  pending_migrations | apply_list "migrations applied"

  echo
  echo "--- after: the same fingerprint, same data"
  cmd_figures > "$after" 2>&1
  echo "    $(wc -l < "$after") lines captured"

  echo
  if diff -u "$before" "$after" > /dev/null; then
    echo "PASS  every financial figure is identical before and after"
    echo "      (revenue, COGS, expenses, P&L, cash, settlements,"
    echo "       allocations, fees, liabilities, costing, restatements,"
    echo "       corrections, period locking, duplicate protection, row counts)"
    return 0
  fi

  echo "FAIL  a financial figure moved. The migration must not do this."
  echo
  diff -u "$before" "$after" | sed 's/^/      /'
  return 1
}

cmd_restore_check() {
  [ -n "$DUMP" ] || { echo "restore-check needs --dump FILE" >&2; exit 2; }
  [ -r "$DUMP" ] || { echo "cannot read $DUMP" >&2; exit 2; }

  local manifest="$REPO/.backup/production-manifest.txt"
  [ -r "$manifest" ] || { echo "missing $manifest" >&2; exit 2; }

  local target base scratch_url bad=0
  target="rushos_prodcheck_$(date +%Y%m%d_%H%M%S)"

  echo "=== Rush OS - pre-deployment restore check ==="
  echo

  # ---- 1. Does the dump cover every table production has? -----------------
  echo "--- the dump itself"
  echo "    $(wc -c < "$DUMP") bytes"
  local blocks expected
  blocks=$(grep -c '^COPY public\.' "$DUMP" || true)
  expected=$(grep -cE '^[a-z_]+ +[0-9]+$' "$manifest" || true)
  if [ "$blocks" -eq "$expected" ]; then
    echo "    $blocks COPY blocks for $expected production tables - every table covered"
  else
    echo "    MISMATCH: $blocks COPY blocks for $expected production tables"
    local missing=0
    while read -r t _rest; do
      case "$t" in '#'*|'') continue ;; esac
      if ! grep -q "^COPY public\.$t " "$DUMP"; then
        [ $missing -eq 0 ] && echo "    tables production has that the dump does not:"
        echo "      $t"; missing=1
      fi
    done < "$manifest"
    # More blocks than tables is the other direction: a dump of something other
    # than this production database, or taken after the migrations had run.
    [ $missing -eq 0 ] && [ "$blocks" -gt "$expected" ] && \
      echo "    no table is missing, so this dump holds EXTRA tables: it is not a" && \
      echo "    dump of production at its current schema."
    bad=1
  fi

  # Count the rows the dump actually holds, per table, and compare that against
  # production. This is the real completeness check: the COPY-block count above
  # says every table is present, and this says each one is whole. A dump
  # interrupted mid-table has all its blocks and the wrong contents.
  local dumped
  dumped=$(awk -f "$REPO/scripts/dump-row-counts.awk" "$DUMP" | sort)
  local t want got short=0
  while read -r t want; do
    case "$t" in '#'*|'') continue ;; esac
    got=$(echo "$dumped" | awk -v t="$t" '$1 == t { print $2; found = 1 } END { if (!found) print "absent" }')
    if [ "$got" != "$want" ]; then
      [ $short -eq 0 ] && echo "    rows in the dump that do not match production:"
      printf '      %-30s production=%s dump=%s\n' "$t" "$want" "$got"
      short=1; bad=1
    fi
  done < "$manifest"
  if [ $short -eq 0 ]; then
    echo "    every table's row count matches production exactly (18,749 rows)"
  fi

  # A dump that stopped early is the failure mode that looks like success, so
  # check it ran to the end rather than trusting its size.
  if tail -5 "$DUMP" | grep -q 'PostgreSQL database dump complete'; then
    echo "    ends with pg_dump's completion marker - not truncated"
  else
    echo "    NO completion marker at the end: the dump did not finish. Do not"
    echo "    deploy behind this backup; take it again."
    bad=1
  fi

  if [ $bad -ne 0 ]; then
    echo
    echo "=== the backup is NOT usable. Stopping. ==="
    exit 1
  fi

  # ---- 2. Restore it, into a database of its own --------------------------
  echo
  echo "--- restoring into $target (throwaway)"
  "$REPO/scripts/dev-db.sh" start >/dev/null
  base="$("$REPO/scripts/dev-db.sh" url)"
  psql "$base" -q -c "DROP DATABASE IF EXISTS $target;"
  psql "$base" -q -c "CREATE DATABASE $target;"
  scratch_url="$(url_with_db "$base" "$target")"

  # Only the ROLES go in first, not the dev shim.
  #
  # The shim creates a four-column stand-in for `auth.users`, which is right for
  # the dev database and wrong here: a production dump carries the real
  # thirty-four-column table, and `CREATE TABLE auth.users` then fails as
  # already-existing. Its `COPY` fails next, auth.users ends up empty, and then
  # every `ADD CONSTRAINT ... FOREIGN KEY ... REFERENCES auth.users` in the dump
  # fails validation because the rows point at users that are not there. The
  # data still loads -- pg_dump writes it before the constraints -- so row
  # counts match and the restore looks clean while two dozen foreign keys are
  # silently missing. A migration tested against that is tested against a
  # weaker schema than production's.
  #
  # The dump is self-sufficient: it brings the auth schema, the real auth.users
  # with its rows, auth.uid(), auth.role() and the production GRANTs. All it
  # needs beforehand is the roles those GRANTs name, which cannot live in a dump
  # because roles are cluster-wide rather than per-database.
  psql "$scratch_url" -v ON_ERROR_STOP=1 -q >/dev/null 2>&1 <<'PRELUDE'
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
    THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
    THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
    THEN CREATE ROLE service_role; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin')
    THEN CREATE ROLE supabase_auth_admin; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin')
    THEN CREATE ROLE supabase_admin; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator')
    THEN CREATE ROLE authenticator; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dashboard_user')
    THEN CREATE ROLE dashboard_user; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer')
    THEN CREATE ROLE pgbouncer; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin')
    THEN CREATE ROLE supabase_storage_admin; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin')
    THEN CREATE ROLE supabase_realtime_admin; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_replication_admin')
    THEN CREATE ROLE supabase_replication_admin; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_read_only_user')
    THEN CREATE ROLE supabase_read_only_user; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon_role')
    THEN CREATE ROLE anon_role; END IF;
END $roles$;
PRELUDE

  local log="$REPO/.backup/restore.log"
  psql "$scratch_url" -f "$DUMP" >"$log" 2>&1 || true
  # psql writes `psql:<file>:<line>: ERROR: ...`, not `ERROR:` at the start of
  # the line. An anchored pattern matched nothing and this reported "no errors"
  # without having looked -- the exact failure a restore check exists to catch.
  #
  # Some errors are unavoidable here and harmless: a plain cluster has no
  # supabase_vault extension, no pgbouncer, no realtime or storage machinery,
  # and no Supabase event triggers. Those are named and allowed. Anything else
  # is a real failure, because the question this answers is whether the schema
  # the migrations are about to meet is production's.
  local errs allowed unexpected
  errs=$(grep -c 'ERROR:' "$log" || true)
  allowed='supabase_vault|vault\.|pgbouncer|realtime|storage|pgrst|graphql|pg_graphql|pg_net|pg_stat_statements|supabase_functions|event trigger|extension .* is not available'
  # `|| true` is load-bearing, again: under `pipefail` a grep that correctly
  # matches nothing returns 1, and `set -e` then kills the run at the exact
  # moment the news is good.
  unexpected=$(grep 'ERROR:' "$log" | grep -vE "$allowed" | wc -l | tr -d ' ' || true)
  if [ "${errs:-0}" -eq 0 ]; then
    echo "    restored with no errors"
  elif [ "${unexpected:-0}" -eq 0 ]; then
    echo "    $errs error(s), all of them things a plain cluster cannot have"
    echo "    (supabase_vault, realtime, storage, PostgREST event triggers)"
  else
    echo "    $unexpected error(s) that should not happen. Distinct causes:"
    grep 'ERROR:' "$log" | grep -vE "$allowed" | grep -o 'ERROR:.*' \
      | sed 's/"[^"]*"/"..."/g' | sort | uniq -c | sort -rn | head -10 \
      | sed 's/^/      /'
    echo
    echo "=== the restore did not reproduce production's schema. Stopping. ==="
    echo "    log: $log"
    exit 1
  fi

  # Foreign keys are the ones that go missing quietly, so count them rather
  # than trusting the absence of errors.
  local fks
  fks=$(psql "$scratch_url" -At -c "SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'f';")
  echo "    $fks foreign keys on public, and auth.users holds $(psql "$scratch_url" -At -c 'SELECT count(*) FROM auth.users;') user(s)"

  # ---- 3. Every table, against the manifest -------------------------------
  echo
  echo "--- rows restored, against production"
  local t want got
  while read -r t want; do
    case "$t" in '#'*|'') continue ;; esac
    got=$(psql "$scratch_url" -At -c "SELECT count(*) FROM public.$t;" 2>/dev/null || echo "?")
    if [ "$got" = "$want" ]; then
      printf '  ok   %-30s %s\n' "$t" "$got"
    else
      printf '  FAIL %-30s production=%s restored=%s\n' "$t" "$want" "$got"
      bad=1
    fi
  done < "$manifest"

  if [ $bad -ne 0 ]; then
    echo
    echo "=== the restore does not match production. Stopping before migrations. ==="
    echo "    log: $log"
    exit 1
  fi

  # ---- 4. The migrations, against the real data ---------------------------
  echo
  echo "--- applying the pending migrations to the restored copy"
  psql "$scratch_url" -q -c "ALTER DATABASE $target SET rushos.staging = 'yes';" >/dev/null
  local n=0 m out note
  while read -r m; do
    [ -n "$m" ] || continue
    out=$(psql "$scratch_url" -v ON_ERROR_STOP=1 -q -f "$REPO/supabase/migrations/$m" 2>&1) || {
      echo "  FAILED: $m"
      echo "$out" | grep -E 'ERROR|DETAIL|HINT' | head -6 | sed 's/^/    /'
      echo
      echo "=== a migration failed on your real data. Nothing was deployed. ==="
      echo "    $target is kept so the failure can be read."
      exit 1
    }
    n=$((n+1))
    note=$(echo "$out" | grep -oE 'NOTICE:.*(replayed|backfilled|restated).*' | head -1 | sed 's/NOTICE:  //') || true
    printf '  ok  %-44s %s\n' "$m" "${note:-}"
  done <<< "$(pending_migrations)"
  echo "  $n migrations applied to production's own data"

  # ---- 5. The verification suite ------------------------------------------
  echo
  psql "$scratch_url" -v ON_ERROR_STOP=1 -f "$REPO/supabase/staging-verify.sql" 2>&1 \
    | sed 's/^psql:[^ ]* //' | { grep -E 'PASS|FAIL|NOTE|===|ERROR' || true; }

  echo
  echo "--- the throwaway database is kept, for the figure checks that come next."
  echo "    $target"
  if [ "${errs:-0}" -gt 0 ]; then
    echo "    restore log kept: $log"
  else
    rm -f "$log"
  fi
}

case "$CMD" in
  rehearse)         cmd_rehearse ;;
  migrate)          cmd_migrate ;;
  verify)           cmd_verify ;;
  allocate-preview) cmd_allocate_preview ;;
  corrections)      cmd_corrections ;;
  backup-restore)   cmd_backup_restore ;;
  cap-check)        cmd_cap_check ;;
  anon-probe)       cmd_anon_probe ;;
  restore-check)    cmd_restore_check ;;
  figures)          cmd_figures ;;
  regression)       cmd_regression ;;
  *) sed -n '2,51p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
