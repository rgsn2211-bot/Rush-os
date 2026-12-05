#!/usr/bin/env bash
#
# Stand up a local Postgres and replay every migration into it, so schema
# changes and SQL-level financial operations can be exercised before anything is
# proposed for production.
#
# WHY THIS EXISTS, AND WHAT IT IS NOT
# -----------------------------------
# `supabase start` is the proper isolated environment, but it needs Docker. Where
# Docker is unavailable (CI sandboxes, this project's cloud dev sessions), there
# was previously no way to test a migration at all. A plain Postgres server plus
# `supabase/dev-shim.sql` gets most of the way there.
#
# It gives you: real DDL, real constraints, real triggers, real RLS policies,
# real transactions. It does NOT give you:
#
#   - PostgREST, so the 1,000-row API cap that truncated the Profit Report is
#     NOT reproduced here. Pagination is covered by unit tests instead.
#   - Supabase Auth or real JWTs. RLS is exercised by setting
#     `request.jwt.claim.sub` by hand (see the `rls` command below).
#   - Storage, Realtime, or Edge Functions.
#   - The production server version. Production runs Postgres 17.6; this uses
#     whichever major version is installed locally. Check before relying on
#     version-specific behaviour.
#
# Prefer `supabase start` whenever Docker is available.
#
# Usage:
#   scripts/dev-db.sh start     # init (if needed) and start the server
#   scripts/dev-db.sh reset     # drop, recreate, replay shim + all migrations
#   scripts/dev-db.sh psql      # open a shell on the dev database
#   scripts/dev-db.sh rls       # demonstrate that worker/owner RLS is enforced
#   scripts/dev-db.sh test      # run supabase/tests/*.sql (atomicity, RLS)
#   scripts/dev-db.sh types     # write src/types/database.ts from THIS schema,
#                               # not from the linked production project
#   scripts/dev-db.sh upto V    # replay only migrations sorting before V
#   scripts/dev-db.sh backfill  # prove a migration's data backfill on
#                               # production-shaped rows created beforehand
#   scripts/dev-db.sh stop      # stop the server
#   scripts/dev-db.sh url       # print the connection string
#
set -euo pipefail

PORT="${RUSHOS_DEV_PG_PORT:-55432}"
BASE="${RUSHOS_DEV_PG_BASE:-/var/lib/postgresql/rushos-dev}"
DB="${RUSHOS_DEV_PG_DB:-rushos}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

find_pgbin() {
  if command -v pg_ctl >/dev/null 2>&1; then
    dirname "$(command -v pg_ctl)"
    return
  fi
  # Debian/Ubuntu keep the server binaries out of PATH; take the highest major.
  local dir
  dir="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)"
  if [ -n "$dir" ]; then echo "$dir"; return; fi
  echo "No Postgres server binaries found (looked for pg_ctl and /usr/lib/postgresql/*/bin)." >&2
  exit 1
}
PGBIN="$(find_pgbin)"

# initdb and the server refuse to run as root, so the work is done as a
# non-root user that owns the data directory.
RUNAS="${RUSHOS_DEV_PG_USER:-postgres}"
as_pg() {
  if [ "$(id -un)" = "$RUNAS" ]; then
    bash -c "$1"
  else
    su "$RUNAS" -s /bin/bash -c "$1"
  fi
}

psql_db() { psql -h "$BASE" -p "$PORT" -U postgres -d "$DB" "$@"; }

cmd_start() {
  if [ ! -d "$BASE/data" ]; then
    mkdir -p "$BASE"
    chown -R "$RUNAS" "$BASE" 2>/dev/null || true
    as_pg "$PGBIN/initdb -D $BASE/data -U postgres --auth=trust -E UTF8" >/dev/null
    echo "Initialised a cluster at $BASE/data"
  fi
  if as_pg "$PGBIN/pg_ctl -D $BASE/data status" >/dev/null 2>&1; then
    echo "Already running on port $PORT"
  else
    as_pg "$PGBIN/pg_ctl -D $BASE/data -l $BASE/server.log -o '-p $PORT -k $BASE' start" >/dev/null
    echo "Started on port $PORT (log: $BASE/server.log)"
  fi
}

cmd_stop() { as_pg "$PGBIN/pg_ctl -D $BASE/data stop" >/dev/null && echo "Stopped"; }

cmd_reset() {
  cmd_start
  psql -h "$BASE" -p "$PORT" -U postgres -q \
    -c "drop database if exists $DB;" -c "create database $DB;"
  psql_db -v ON_ERROR_STOP=1 -q -f "$REPO/supabase/dev-shim.sql"
  local count=0
  for f in "$REPO"/supabase/migrations/*.sql; do
    if ! out=$(psql_db -v ON_ERROR_STOP=1 -q -f "$f" 2>&1); then
      echo "MIGRATION FAILED: $(basename "$f")" >&2
      echo "$out" >&2
      exit 1
    fi
    count=$((count + 1))
  done
  echo "Replayed $count migrations into $DB"
  psql_db -tAc "select count(*) || ' tables in public' from information_schema.tables
                where table_schema='public' and table_type='BASE TABLE';"
}

# The rule that matters most: a worker must never reach financial data.
cmd_rls() {
  psql_db -tA <<'SQL'
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111','worker@example.test'),
  ('22222222-2222-2222-2222-222222222222','owner@example.test')
on conflict (id) do nothing;
update profiles set role='worker' where id='11111111-1111-1111-1111-111111111111';
update profiles set role='owner'  where id='22222222-2222-2222-2222-222222222222';
insert into cash_movements
  (direction, reason, amount_fils, method, occurred_on, affects_pl, account, created_by)
  values ('in','rls probe',100000,'Cash','2026-07-01',false,'register',
          '22222222-2222-2222-2222-222222222222');

set role authenticated;
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
select 'worker sees cash_movements: ' || count(*) || '  (must be 0)' from cash_movements;
set request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';
select 'owner  sees cash_movements: ' || count(*) || '  (must be > 0)' from cash_movements;
reset role;
SQL
}

# The SQL-level tests: atomicity under a real transaction, and RLS under a real
# role switch. Neither can be proved from application code.
cmd_test() {
  cmd_reset >/dev/null
  local failed=0
  for f in "$REPO"/supabase/tests/*.sql; do
    [ -e "$f" ] || { echo "No SQL tests found."; return 0; }
    echo "--- $(basename "$f")"
    if ! psql_db -v ON_ERROR_STOP=1 -f "$f" 2>&1 | grep -Ev '^(DO|SET|RESET)$'; then
      failed=1
    fi
  done
  [ $failed -eq 0 ] || { echo "SQL tests FAILED" >&2; exit 1; }
}

# Generate src/types/database.ts from this cluster.
#
# `supabase gen types --linked` reads PRODUCTION, which only has the migrations
# already approved — so it would emit types missing every table and column this
# branch adds, and the compiler would then report the new code as wrong. It also
# needs Docker, which is absent here. Migrations are replayed first, so the types
# always describe the branch rather than whatever the cluster was left holding.
cmd_types() {
  cmd_reset >/dev/null
  psql_db -v ON_ERROR_STOP=1 -q -f "$REPO/supabase/gen-types.sql" \
    | node "$REPO/scripts/gen-types.mjs"
}

# Replay only the migrations that sort strictly before $1, so the next one can
# be tested against data that already exists — which is the situation every
# production migration actually faces.
cmd_upto() {
  local stop="${1:?usage: dev-db.sh upto <version-prefix>}"
  cmd_start
  psql -h "$BASE" -p "$PORT" -U postgres -q \
    -c "drop database if exists $DB;" -c "create database $DB;"
  psql_db -v ON_ERROR_STOP=1 -q -f "$REPO/supabase/dev-shim.sql"
  local count=0
  for f in "$REPO"/supabase/migrations/*.sql; do
    [[ "$(basename "$f")" < "$stop" ]] || continue
    psql_db -v ON_ERROR_STOP=1 -q -f "$f" >/dev/null || {
      echo "MIGRATION FAILED: $(basename "$f")" >&2; exit 1; }
    count=$((count + 1))
  done
  echo "Replayed $count migrations (everything before $stop)"
}

# A data backfill can only be tested against rows that existed before the
# migration ran, so these cannot run in the ordinary suite. They live in
# supabase/tests/backfill/ so the `test` glob does not pick them up, and each
# needs its own fixture-then-migration sequence.
# Test the DATA backfills, which the ordinary `test` runner cannot reach.
#
# `test` replays every migration first, so by the time it runs there are no
# pre-migration rows left for a backfill to act on — and against an empty
# cluster a backfill assertion passes vacuously, proving nothing. Each entry
# below replays migrations up to (not including) one version, seeds a fixture
# shaped like production was at that point, runs just that migration, and then
# asserts what its backfill produced.
#
# Fields: <stop-version> <fixture> <migration> <assertions>
BACKFILLS=(
  "20260728 pre_three_dates.sql 20260728_expense_three_dates.sql three_dates.sql"
  "20260804 pre_cost_history.sql 20260804_inventory_cost_history.sql cost_history.sql"
  "20260807 pre_settlement_dates.sql 20260807_settlement_dates.sql settlement_dates.sql"
  "20260809 pre_fee_kinds.sql 20260809_platform_fee_kinds.sql fee_kinds.sql"
  "20260810 pre_settlement_allocations.sql 20260810_settlement_allocations.sql settlement_allocations.sql"
)

cmd_backfill() {
  local failed=0
  for entry in "${BACKFILLS[@]}"; do
    read -r stop fixture migration assertions <<<"$entry"
    echo "--- $assertions (backfill of $migration)"
    cmd_upto "$stop" >/dev/null
    psql_db -v ON_ERROR_STOP=1 -q \
      -f "$REPO/supabase/tests/fixtures/$fixture"
    psql_db -v ON_ERROR_STOP=1 -q \
      -f "$REPO/supabase/migrations/$migration" >/dev/null
    if ! psql_db -v ON_ERROR_STOP=1 \
      -f "$REPO/supabase/tests/backfill/$assertions" 2>&1 \
      | grep -Ev '^(DO|SET|RESET|UPDATE [0-9]+|SELECT [0-9]+)$'; then
      failed=1
    fi
  done
  [ $failed -eq 0 ] || { echo "Backfill tests FAILED" >&2; exit 1; }
}

cmd_url() { echo "postgresql://postgres@localhost:$PORT/$DB?host=$BASE"; }

case "${1:-}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  reset) cmd_reset ;;
  psql) cmd_start >/dev/null; psql_db ;;
  rls) cmd_rls ;;
  test) cmd_test ;;
  types) cmd_types ;;
  upto) shift; cmd_upto "$@" ;;
  backfill) cmd_backfill ;;
  url) cmd_url ;;
  *) sed -n '/^# Usage:/,/^#$/p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
