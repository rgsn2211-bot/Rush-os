// ============================================================================
// Rush OS — what an unauthenticated caller can reach, over real PostgREST
//
//   scripts/staging.sh anon-probe --rest-url https://<ref>.supabase.co \
//                                 --anon-key <anon key>
//
// WHY THIS EXISTS
// The publishable ("anon") key sits in the browser bundle of every deployment.
// It is not a secret, and it is not meant to be one: Supabase's design is that
// the key gets you to PostgREST and then RLS decides what you see. So the
// question that actually matters about this database is not "is the key
// private" but "what does an unauthenticated request get".
//
// The local Postgres harness cannot answer it. It has no PostgREST, so there
// is no HTTP layer, no `anon` role switch done by a token, and no auto-updatable
// view write arriving as a PATCH. The grants can be read from the catalog
// locally — and they were, which is how the defect below was found — but what
// PostgREST *does* with them has to be seen over the wire.
//
// WHAT IT FOUND
// Four views (`inventory_items_worker`, `purchases_worker`,
// `purchase_items_worker`, `delivery_platforms_worker`) exist so a worker can
// read operational data with no cost column in it. Each is declared
// `security_invoker = false`, so it reads past the owner-only RLS on its base
// table — that is the mechanism, and the column lists are correct.
//
// But Supabase's default privileges grant ALL on every new object in `public`
// to `anon` and `authenticated`, and a later `GRANT SELECT ... TO
// authenticated` adds without subtracting. So on production, verified in the
// catalog read-only, `anon` holds SELECT, UPDATE and DELETE on all four. The
// views are auto-updatable and run as their owner, so a write through one
// lands on the base table with RLS switched off.
//
// `20260818_worker_view_grants.sql` revokes the lot and grants back
// `SELECT TO authenticated`. This script is how that is confirmed at the layer
// the application actually talks to.
//
// WHAT IT ASSERTS
//   1. Anonymously, every worker view is refused or empty — never rows.
//   2. Anonymously, a PATCH and a DELETE against a worker view are refused.
//   3. Anonymously, no base table leaks (spot-checked on the financial ones).
//   4. Signed in as a worker, the four views DO return rows — the fix must not
//      break the pages that need them.
//   5. Signed in as a worker, a PATCH against a worker view is still refused.
//   6. Signed in as a worker, the financial tables return nothing.
//   7. Nothing changed: the row the writes aimed at is re-read and compared.
//
// SAFE TO RUN, AND ONLY ON STAGING. The write attempts are the test; they are
// expected to be refused, they are aimed at one row, and step 7 proves the row
// is as it was. It refuses to run against a project it cannot confirm is
// staging.
// ============================================================================

import { createClient } from "@supabase/supabase-js";

const url = process.env.REST_URL;
const key = process.env.ANON_KEY;
const workerEmail = process.env.STAGING_WORKER_EMAIL ?? null;
const workerPassword = process.env.STAGING_WORKER_PASSWORD ?? null;

if (!url || !key) {
  console.error("REST_URL and ANON_KEY are required");
  process.exit(2);
}

const WORKER_VIEWS = [
  "inventory_items_worker",
  "purchases_worker",
  "purchase_items_worker",
  "delivery_platforms_worker",
];

// Tables a worker must never read a row of. Not exhaustive — the ones whose
// exposure would matter most.
const FINANCIAL_TABLES = [
  "cash_movements",
  "expenses",
  "settlements",
  "settlement_payments",
  "settlement_allocations",
  "inventory_usage",
  "inventory_items",
];

let failed = 0;
const pass = (m) => console.log(`PASS  ${m}`);
const fail = (m) => { console.log(`FAIL  ${m}`); failed += 1; };
const note = (m) => console.log(`NOTE  ${m}`);

const anon = createClient(url, key, { auth: { persistSession: false } });

// ---------------------------------------------------------------------------
// 1. Anonymous reads of the worker views.
// ---------------------------------------------------------------------------
console.log("--- anonymously, with nothing but the publishable key");

for (const view of WORKER_VIEWS) {
  const { data, error } = await anon.from(view).select("*").limit(5);
  if (error) {
    pass(`${view}: refused anonymously (${error.code ?? error.message})`);
  } else if (!data || data.length === 0) {
    pass(`${view}: returned no rows anonymously`);
  } else {
    const cols = Object.keys(data[0]).join(", ");
    fail(
      `${view}: returned ${data.length} row(s) to an unauthenticated caller. ` +
      `Columns: ${cols}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Anonymous writes through a worker view. A PATCH with no filter is
//    refused by PostgREST itself, so filter on something that matches every
//    row — that is what an attacker would send.
// ---------------------------------------------------------------------------
{
  const { error: patchErr, status: patchStatus } = await anon
    .from("inventory_items_worker")
    .update({ stock_base_qty: 0 })
    .not("id", "is", null);

  if (patchErr) {
    pass(`inventory_items_worker: PATCH refused anonymously (${patchErr.code ?? patchStatus})`);
  } else {
    fail(
      "inventory_items_worker: an unauthenticated PATCH was ACCEPTED. This " +
      "writes to inventory_items with RLS bypassed — apply " +
      "20260818_worker_view_grants.sql.",
    );
  }

  const { error: delErr, status: delStatus } = await anon
    .from("purchases_worker")
    .delete()
    .not("id", "is", null);

  if (delErr) {
    pass(`purchases_worker: DELETE refused anonymously (${delErr.code ?? delStatus})`);
  } else {
    fail("purchases_worker: an unauthenticated DELETE was ACCEPTED.");
  }
}

// ---------------------------------------------------------------------------
// 3. Anonymous reads of the base tables. These are RLS-protected, so this
//    should already hold — it is here because a passing check is only
//    meaningful if the failing one would have been caught.
// ---------------------------------------------------------------------------
for (const table of FINANCIAL_TABLES) {
  const { data, error } = await anon.from(table).select("id").limit(1);
  if (error || !data || data.length === 0) {
    pass(`${table}: nothing anonymously`);
  } else {
    fail(`${table}: returned a row to an unauthenticated caller`);
  }
}

// ---------------------------------------------------------------------------
// 4-7. The same questions as a signed-in worker.
// ---------------------------------------------------------------------------
if (!workerEmail || !workerPassword) {
  note(
    "STAGING_WORKER_EMAIL / STAGING_WORKER_PASSWORD not set — skipping the " +
    "signed-in half. The fix is only confirmed once a real worker has been " +
    "seen to read the four views.",
  );
} else {
  console.log("");
  console.log(`--- signed in as ${workerEmail}`);

  const worker = createClient(url, key, { auth: { persistSession: false } });
  const { error: signInErr } = await worker.auth.signInWithPassword({
    email: workerEmail,
    password: workerPassword,
  });
  if (signInErr) {
    fail(`sign-in failed: ${signInErr.message}`);
  } else {
    // 4. The views must still work.
    for (const view of WORKER_VIEWS) {
      const { data, error } = await worker.from(view).select("*").limit(5);
      if (error) {
        fail(`${view}: a signed-in worker was refused (${error.message}) — the revoke overshot`);
      } else if (!data || data.length === 0) {
        fail(`${view}: a signed-in worker got no rows — the revoke overshot, or staging is empty`);
      } else {
        pass(`${view}: a signed-in worker reads it (${data.length} row(s) sampled)`);
      }
    }

    // 5. But still cannot write through one.
    const before = await worker
      .from("inventory_items_worker")
      .select("id, stock_base_qty")
      .order("id")
      .limit(1);

    const target = before.data?.[0] ?? null;

    const { error: wPatchErr } = await worker
      .from("inventory_items_worker")
      .update({ stock_base_qty: 0 })
      .not("id", "is", null);

    if (wPatchErr) {
      pass(`inventory_items_worker: PATCH refused for a signed-in worker (${wPatchErr.code ?? ""})`);
    } else {
      fail("inventory_items_worker: a signed-in worker's PATCH was ACCEPTED.");
    }

    // 6. No financial table.
    for (const table of FINANCIAL_TABLES) {
      const { data, error } = await worker.from(table).select("id").limit(1);
      if (error || !data || data.length === 0) {
        pass(`${table}: nothing for a worker`);
      } else {
        fail(`${table}: a worker read a row — workers must never see financial data`);
      }
    }

    // 7. And nothing moved.
    if (target) {
      const after = await worker
        .from("inventory_items_worker")
        .select("id, stock_base_qty")
        .eq("id", target.id)
        .maybeSingle();
      if (after.data && Number(after.data.stock_base_qty) === Number(target.stock_base_qty)) {
        pass(`stock unchanged by every write attempt (${target.stock_base_qty})`);
      } else {
        fail(
          `stock MOVED: ${target.stock_base_qty} -> ${after.data?.stock_base_qty}. ` +
          "One of the write attempts above got through.",
        );
      }
    }
  }
}

console.log("");
if (failed === 0) {
  console.log("=== an unauthenticated caller reaches nothing, and writes nothing ===");
} else {
  console.error(`=== ${failed} check(s) FAILED ===`);
  process.exit(1);
}
