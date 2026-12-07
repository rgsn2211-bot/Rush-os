#!/usr/bin/env bash
# Build the one-transaction production deployment bundle.
#
# Why this exists: the owner has psql but not the Supabase CLI, so the pending
# migrations are applied by hand. Applying them one file at a time risks
# stopping half-way and leaving the schema between two states. Every pending
# migration was checked to be free of non-transactional DDL (no CONCURRENTLY,
# no VACUUM/REINDEX, no ALTER TYPE ... ADD VALUE, no CREATE/ALTER DATABASE),
# so all of them can go inside a single BEGIN/COMMIT: either production ends
# up fully migrated, or it ends up untouched. There is no middle state.
#
# Regenerate with:  bash scripts/build-deploy-bundle.sh
set -euo pipefail

cd "$(dirname "$0")/.."

BASELINE="20260726"          # last version already applied to production
OUT="supabase/deploy/apply-pending.sql"

mapfile -t files < <(
  ls supabase/migrations/*.sql \
    | awk -F/ -v b="${BASELINE}_zzz" '{ if ($NF > b) print }' \
    | sort
)

if [ ${#files[@]} -eq 0 ]; then
  echo "nothing pending after $BASELINE" >&2
  exit 1
fi

versions=()
names=()
for f in "${files[@]}"; do
  base=$(basename "$f" .sql)
  versions+=( "${base%%_*}" )
  names+=( "${base#*_}" )
done

# `'a','b',...` for the already-applied guard
in_list=$(printf "'%s'," "${versions[@]}"); in_list="${in_list%,}"

{
  cat <<HEADER
-- ===========================================================================
-- Rush OS — production deployment bundle
--
-- GENERATED FILE. Do not edit by hand; run scripts/build-deploy-bundle.sh.
--
-- Applies the ${#files[@]} migrations after ${BASELINE} as ONE transaction.
-- Either all of them commit, or none of them do.
--
--   psql "<session-pooler-url>" -f supabase/deploy/apply-pending.sql
--
-- Safe to attempt twice: the pre-flight check below refuses to run if any of
-- these versions is already recorded, so a re-run cannot double-apply.
-- ===========================================================================

\\set ON_ERROR_STOP on
\\timing on

BEGIN;

-- Fail fast rather than queue behind a long-running query from the live app.
SET lock_timeout = '15s';
SET statement_timeout = '600s';

-- ---------------------------------------------------------------------------
-- Pre-flight: is this the right database, and is it in the expected state?
-- ---------------------------------------------------------------------------
DO \$preflight\$
DECLARE
  v_already text;
BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NULL THEN
    RAISE EXCEPTION
      'This database has no supabase_migrations.schema_migrations table, so it '
      'is not the Rush OS Supabase project. Nothing has been applied.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '${BASELINE}'
  ) THEN
    RAISE EXCEPTION
      'Migration ${BASELINE} is not recorded as applied here. This bundle is built '
      'to run straight after it. Nothing has been applied.';
  END IF;

  SELECT string_agg(version, ', ' ORDER BY version) INTO v_already
  FROM supabase_migrations.schema_migrations
  WHERE version IN (${in_list});

  IF v_already IS NOT NULL THEN
    RAISE EXCEPTION
      'Already applied here: %. This bundle has run before, so it will not run '
      'again. Nothing has been applied.', v_already;
  END IF;

  RAISE NOTICE 'Pre-flight OK: baseline ${BASELINE} present, ${#files[@]} migrations pending.';
END \$preflight\$;
HEADER

  i=0
  for f in "${files[@]}"; do
    i=$((i + 1))
    base=$(basename "$f")
    printf '\n\n'
    echo "-- ==========================================================================="
    echo "-- ${i}/${#files[@]}  ${base}"
    echo "-- ==========================================================================="
    echo "\\echo '  [${i}/${#files[@]}] ${base}'"
    echo
    cat "$f"
  done

  printf '\n\n'
  cat <<'MARKER'
-- ===========================================================================
-- Record the migrations, so a future Supabase CLI does not try to re-apply them
-- ===========================================================================
\echo '  recording migration history'

MARKER

  for idx in "${!versions[@]}"; do
    printf "INSERT INTO supabase_migrations.schema_migrations (version, name)\n  VALUES ('%s', '%s');\n" \
      "${versions[$idx]}" "${names[$idx]}"
  done

  cat <<FOOTER

-- ---------------------------------------------------------------------------
-- Post-flight: say out loud what landed, before the commit
-- ---------------------------------------------------------------------------
DO \$postflight\$
DECLARE
  v_recorded  int;
  v_allocs    int;
  v_retired   int;
BEGIN
  SELECT count(*) INTO v_recorded
  FROM supabase_migrations.schema_migrations
  WHERE version IN (${in_list});

  IF v_recorded <> ${#files[@]} THEN
    RAISE EXCEPTION 'Expected ${#files[@]} migrations recorded, found %. Rolling back.', v_recorded;
  END IF;

  SELECT count(*) INTO v_allocs  FROM settlement_allocations;
  SELECT count(*) INTO v_retired FROM settlements WHERE status = 'received';

  RAISE NOTICE '';
  RAISE NOTICE 'All ${#files[@]} migrations applied and recorded.';
  RAISE NOTICE 'Settlement allocation ledger: % rows, % days fully retired.',
               v_allocs, v_retired;
  RAISE NOTICE 'Nothing is live until the COMMIT on the next line succeeds.';
END \$postflight\$;

COMMIT;

\\echo ''
\\echo 'Committed. Production is now on migration ${versions[-1]}.'
FOOTER
} > "$OUT"

echo "wrote $OUT  ($(wc -l < "$OUT") lines, ${#files[@]} migrations)"
