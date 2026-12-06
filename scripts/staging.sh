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
# NEVER point any of this at production. `rehearse` TRUNCATEs business tables
# and refuses to run unless the database is marked staging; `migrate` changes
# the schema; `anon-probe` makes write attempts that are supposed to be refused,
# and insists on the staging marker for that reason. The read-only commands are
# `verify`, `allocate-preview`, `corrections` and `cap-check`.
# =============================================================================
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CMD="${1:-}"; shift || true
DB_URL=""; REST_URL=""; ANON_KEY=""; KEEP_DUMP=""

while [ $# -gt 0 ]; do
  case "$1" in
    --db-url)   DB_URL="$2"; shift 2 ;;
    --rest-url) REST_URL="$2"; shift 2 ;;
    --anon-key) ANON_KEY="$2"; shift 2 ;;
    --keep-dump) KEEP_DUMP=yes; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# The last migration production has applied. Everything after it is pending.
LAST_APPLIED="20260726_purchase_unit_cost_precision.sql"

db() {
  if [ -n "$DB_URL" ]; then echo "$DB_URL"
  else "$REPO/scripts/dev-db.sh" url; fi
}

psql_q() { psql "$(db)" -v ON_ERROR_STOP=1 -q "$@"; }

pending_migrations() {
  # Everything strictly after LAST_APPLIED, in version order. Sorting the
  # filenames is the same order the Supabase CLI applies them in.
  ls "$REPO/supabase/migrations" | sort | awk -v last="$LAST_APPLIED" '$0 > last'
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

cmd_rehearse() {
  echo "=== Rush OS staging rehearsal ==="
  echo
  if [ -z "$DB_URL" ]; then
    echo "--- resetting the local cluster to $LAST_APPLIED"
    # `upto` stops BEFORE the named file, so name the first pending one.
    "$REPO/scripts/dev-db.sh" upto "$(pending_migrations | head -1)" >/dev/null
    psql "$(db)" -q -c "ALTER DATABASE rushos SET rushos.staging = 'yes';"
  else
    echo "--- using the database you gave; it must already be at $LAST_APPLIED"
  fi

  refuse_production

  echo "--- seeding production's shape (synthetic values)"
  psql_q -f "$REPO/supabase/staging-seed.sql" 2>&1 \
    | { grep -E "NOTICE:  ( {2}[a-z_]+ +[0-9]+|---)" || true; } \
    | sed 's/^[^N]*NOTICE:  //'

  echo
  echo "--- applying the pending migrations"
  local n=0
  while read -r m; do
    [ -n "$m" ] || continue
    local out; out=$(psql "$(db)" -v ON_ERROR_STOP=1 -q -f "$REPO/supabase/migrations/$m" 2>&1) || {
      echo "FAILED: $m"; echo "$out" | grep -E "ERROR|DETAIL" | head -4; exit 1; }
    n=$((n+1))
    # `|| true` is load-bearing: grep exits 1 when a migration prints no
    # notice, and under `set -e` that would abort the run with no message.
    local note
    note=$(echo "$out" | grep -oE "NOTICE:.*(replayed|backfilled).*" | head -1 | sed 's/NOTICE:  //') || true
    printf "  ok  %-44s %s\n" "$m" "${note:-}"
  done <<< "$(pending_migrations)"
  echo "  $n migrations applied"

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

case "$CMD" in
  rehearse)         cmd_rehearse ;;
  migrate)          cmd_migrate ;;
  verify)           cmd_verify ;;
  allocate-preview) cmd_allocate_preview ;;
  corrections)      cmd_corrections ;;
  backup-restore)   cmd_backup_restore ;;
  cap-check)        cmd_cap_check ;;
  anon-probe)       cmd_anon_probe ;;
  *) sed -n '2,45p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
