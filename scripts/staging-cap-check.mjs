// ============================================================================
// Rush OS — prove the 1,000-row PostgREST cap is handled, against real Supabase
//
//   scripts/staging.sh cap-check --rest-url https://<ref>.supabase.co \
//                                --anon-key <anon key>
//
// This is the one check the local Postgres harness structurally cannot run.
// `scripts/dev-db.sh` has no PostgREST, so the cap does not exist there and a
// query that would truncate in production returns everything locally. The
// defect this guards was live: `inventory_usage` holds 9,595 rows, the cap is
// 1,000, COGS and losses silently stopped at 14 August, and the Profit report
// read +638.472 BHD against a true loss of 749.464.
//
// It reads only, through the anon key and the same @supabase/supabase-js the
// application uses, so it exercises the real client, real HTTP, real Range
// headers and real PostgREST. Sign-in is required for RLS-protected tables, so
// pass credentials if the tables are not readable anonymously.
//
// What it asserts, per table over the cap:
//   1. A bare .select() does NOT return everything — i.e. the cap is real here.
//      If this fails the environment is not configured like production and the
//      rest of the check proves nothing.
//   2. A paged read returns every row, matching the count from a HEAD request.
//   3. Pages do not overlap or skip: the set of ids is exactly the full set.
// ============================================================================

import { createClient } from "@supabase/supabase-js";

const url = process.env.REST_URL;
const key = process.env.ANON_KEY;
const email = process.env.STAGING_EMAIL ?? null;
const password = process.env.STAGING_PASSWORD ?? null;

if (!url || !key) {
  console.error("REST_URL and ANON_KEY are required");
  process.exit(2);
}

const db = createClient(url, key, { auth: { persistSession: false } });

if (email && password) {
  const { error } = await db.auth.signInWithPassword({ email, password });
  if (error) {
    console.error(`sign-in failed: ${error.message}`);
    process.exit(1);
  }
  console.log(`signed in as ${email}`);
} else {
  console.log("no STAGING_EMAIL / STAGING_PASSWORD given — reading anonymously");
}

// The three tables that exceed the cap in production. `id` is the stable key
// every one of them has.
const TABLES = ["inventory_usage", "pos_sales_rows", "pos_raw_rows"];
const PAGE = 1000;

let failed = 0;

function pass(msg) { console.log(`PASS  ${msg}`); }
function fail(msg) { console.log(`FAIL  ${msg}`); failed += 1; }

for (const table of TABLES) {
  // How many rows are really there, asked for in a way the cap cannot affect.
  const { count, error: countErr } = await db
    .from(table)
    .select("*", { count: "exact", head: true });

  if (countErr) {
    fail(`${table}: cannot count (${countErr.message})`);
    continue;
  }
  if (count === null) {
    fail(`${table}: no count returned`);
    continue;
  }
  if (count <= PAGE) {
    fail(`${table}: only ${count} rows — seed more before trusting this check`);
    continue;
  }

  // 1. The cap must actually bite here, or this environment is not like
  //    production and a passing paged read would mean nothing.
  const { data: bare, error: bareErr } = await db.from(table).select("id");
  if (bareErr) {
    fail(`${table}: unpaged read errored (${bareErr.message})`);
    continue;
  }
  if (bare.length >= count) {
    fail(
      `${table}: an unpaged read returned all ${bare.length} of ${count} rows, ` +
      `so there is no row cap on this project. Production caps at ${PAGE}; ` +
      `this check cannot prove anything here.`,
    );
    continue;
  }
  pass(`${table}: the cap is real — an unpaged read gave ${bare.length} of ${count}`);

  // 2 and 3. Page through it the way the repository layer does: a total order
  //    with id as the final tiebreaker, because .range() is OFFSET/LIMIT and
  //    without a stable order pages can overlap or skip.
  const ids = new Set();
  let from = 0;
  let pages = 0;
  for (;;) {
    const { data, error } = await db
      .from(table)
      .select("id")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      fail(`${table}: page at ${from} errored (${error.message})`);
      break;
    }
    pages += 1;
    for (const row of data) ids.add(row.id);
    if (data.length < PAGE) break;
    from += PAGE;
    if (pages > 200) {
      fail(`${table}: more than 200 pages — refusing to loop further`);
      break;
    }
  }

  if (ids.size === count) {
    pass(`${table}: paged read returned all ${count} rows in ${pages} pages`);
    pass(`${table}: no page overlapped or skipped (${ids.size} distinct ids)`);
  } else {
    fail(
      `${table}: paged read returned ${ids.size} distinct ids but the table ` +
      `holds ${count}. ${ids.size < count ? "Rows were skipped." : "Rows were double-counted."}`,
    );
  }
}

console.log("");
if (failed === 0) {
  console.log("=== pagination holds against real PostgREST ===");
} else {
  console.error(`=== ${failed} check(s) FAILED ===`);
  process.exit(1);
}
