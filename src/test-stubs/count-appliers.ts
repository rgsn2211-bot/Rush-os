import type { FakeDb } from "./fake-supabase";

/**
 * Write what a count plan says, onto the fake tables.
 *
 * `rpc` in the fake Supabase is a recorder, for the reason written there: an
 * atomic operation re-implemented in TypeScript means tests passing against a
 * second copy of logic production never runs. These two are the narrow
 * exception, and the reason is mechanical rather than a change of mind.
 *
 * A recorder cannot represent a sequence where one call's figures depend on an
 * earlier call's effect — `restoreCountLine` after an approval, a second edit
 * after the first — because the service would read stock no applier had
 * touched. So the applier has to be reachable while the service runs, not
 * replayed after it returns.
 *
 * What is emulated here is only the WRITING: the shelf, the ledger row, each
 * line's value, the usage rows, the line set, the header, the status. The plan itself — which position
 * the count is measured against, the variance, the unit cost, whether a line
 * writes anything at all — is computed in src/services/inventory-count.ts and
 * is what these tests are for.
 *
 * What is NOT emulated, and is therefore asserted only against a real engine
 * in `supabase/tests/count_approval.sql`: the transaction, the row locks, the
 * guard that refuses a plan computed against a position that has moved, and
 * the status gate that stops a retry or a concurrent approval adjusting twice.
 * If this file and that one ever disagree, that one is right.
 *
 * Mirrors `apply_stock_delta` for the ledger row, including its one rule for
 * the running average: null at zero quantity, a real quotient otherwise (a
 * negative position carries the rate its shortfall is held at).
 */

type Row = Record<string, unknown>;

interface PlanLine {
  line_id: string;
  inventory_item_id: string;
  value_fils: number;
  writes_stock: boolean;
  qty_delta: number;
  value_delta: number;
  unit_cost_fils: number | null;
  occurred_on: string;
  /**
   * The position the deltas were computed against. Not used here — the real
   * function compares them to the locked row and refuses the plan if they have
   * moved, which is asserted in supabase/tests/count_approval.sql.
   */
  qty_before: number;
  value_before: number;
  usage: { qty_base: number; cogs_fils: number; usage_class: string } | null;
}

/**
 * The plan the service last asked for, from whichever applier carried it.
 *
 * Both appliers take the same per-line plan; the approval carries it as
 * `p_lines`, the editor as `p_plan` (whose `p_lines` is the replacement line
 * SET, not a plan).
 */
export function lastCountPlan(f: FakeDb): {
  fn: string;
  countId: string;
  lines: PlanLine[];
  guard: Row | null;
  expectStatus: string;
  setStatus: string | null;
  reviewedBy: string | null;
} | null {
  const call = [...f.rpcCalls]
    .reverse()
    .find(
      (c) => c.fn === "apply_count_approval" || c.fn === "apply_count_edit",
    );
  if (!call) return null;
  const args = call.args as Row;
  const plan =
    call.fn === "apply_count_edit" ? args.p_plan : args.p_lines;
  return {
    fn: call.fn,
    countId: String(args.p_count_id),
    lines: (plan as PlanLine[]) ?? [],
    guard: (args.p_guard as Row | null) ?? null,
    expectStatus: String(args.p_expect_status),
    setStatus:
      args.p_set_status === null || args.p_set_status === undefined
        ? null
        : String(args.p_set_status),
    reviewedBy: args.p_reviewed_by === null ? null : String(args.p_reviewed_by),
  };
}

/**
 * The count appliers the fake dispatches, by function name. Anything else
 * stays a pure recording.
 */
export const COUNT_APPLIERS: Record<
  string,
  (f: FakeDb, args: Row) => Promise<void>
> = {
  apply_count_approval: (f, args) => applyPlan(f, args),
  apply_count_edit: (f, args) => applyEdit(f, args),
  revert_count_stock: (f, args) =>
    applyRevert(f, String(args.p_count_id)),
};

async function applyPlan(f: FakeDb, args: Row): Promise<void> {
  const countId = String(args.p_count_id);
  await applyPlanLines(f, countId, (args.p_lines as PlanLine[]) ?? []);
  await saveReceiptOrder(f, countId, args);
  await setCountStatus(f, countId, args);
}

/**
 * Mirror of `save_count_receipt_order`: upsert the owner's delivery-ordering
 * answers on the (count, purchase) pair.
 *
 * Emulated here for the same mechanical reason as the plan itself — the service
 * reads these answers back on the NEXT call, so a recorder would have a re-run
 * find no saved answer and silently fall to the default, which is the exact bug
 * these tests exist to catch. An empty array changes nothing and never clears.
 */
async function saveReceiptOrder(
  f: FakeDb,
  countId: string,
  args: Row,
): Promise<void> {
  const order = (args.p_receipt_order as Row[]) ?? [];
  for (const o of order) {
    // A null answer forgets the pair, so the recorded times decide it.
    if (o.arrived_after === null || o.arrived_after === undefined) {
      await f
        .from("count_receipt_order")
        .delete()
        .eq("count_id", countId)
        .eq("purchase_id", o.purchase_id);
      continue;
    }
    await f.from("count_receipt_order").upsert(
      {
        count_id: countId,
        purchase_id: o.purchase_id,
        arrived_after: o.arrived_after,
        decided_by: args.p_reviewed_by ?? null,
        decided_at: new Date().toISOString(),
      },
      { onConflict: "count_id,purchase_id" },
    );
  }
}

/**
 * Correct a count: revert its stock effect, rewrite its header and line set,
 * re-apply the plan, set the status. Same order as `apply_count_edit`, which
 * does all of it in one transaction — the atomicity is what the fake cannot
 * show, and is asserted in supabase/tests/count_approval.sql.
 */
async function applyEdit(f: FakeDb, args: Row): Promise<void> {
  const countId = String(args.p_count_id);

  if (args.p_revert_first === true) {
    await applyRevert(f, countId);
  }

  await f
    .from("inventory_counts")
    .update({
      notes: args.p_notes ?? null,
      effective_on: args.p_effective_on ?? null,
      // Only when the caller says so, exactly as the SQL does: an edit that
      // says nothing about the time must leave a recorded moment — or a
      // historical unknown — untouched.
      ...(args.p_set_effective_at === true
        ? { effective_at: args.p_effective_at ?? null }
        : {}),
    })
    .eq("id", countId);

  await f.from("inventory_count_items").delete().eq("count_id", countId);

  for (const line of (args.p_lines as Row[]) ?? []) {
    await f.from("inventory_count_items").insert({
      id: line.id,
      count_id: countId,
      inventory_item_id: line.inventory_item_id,
      expected_base_qty: line.expected_base_qty,
      counted_base_qty: line.counted_base_qty,
      variance_base_qty: line.variance_base_qty,
      value_fils: 0,
      excluded_at: line.excluded_at ?? null,
      excluded_by: line.excluded_by ?? null,
      excluded_kept_stock: line.excluded_kept_stock ?? null,
    });
  }

  await applyPlanLines(f, countId, (args.p_plan as PlanLine[]) ?? []);

  await saveReceiptOrder(f, countId, args);

  // A pending count is only corrected, not reviewed: its status is left alone.
  if (args.p_set_status !== null && args.p_set_status !== undefined) {
    await setCountStatus(f, countId, args);
  }
}

async function setCountStatus(
  f: FakeDb,
  countId: string,
  args: Row,
): Promise<void> {
  await f
    .from("inventory_counts")
    .update({
      status: String(args.p_set_status),
      reviewed_by: args.p_reviewed_by ?? null,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", countId);
}

async function applyPlanLines(
  f: FakeDb,
  countId: string,
  lines: PlanLine[],
): Promise<void> {
  for (const line of lines) {
    const item = (f.tables.inventory_items ?? []).find(
      (r) => r.id === line.inventory_item_id,
    );
    // The function skips an item that has genuinely gone, and keeps the rest.
    if (!item) continue;

    if (line.writes_stock) {
      await adjustStockDelta(f, line, countId, item);
    }

    await f
      .from("inventory_count_items")
      .update({ value_fils: line.value_fils })
      .eq("id", line.line_id);

    if (line.usage) {
      await f.from("inventory_usage").insert({
        occurred_on: line.occurred_on,
        source_type: "count",
        source_id: countId,
        inventory_item_id: line.inventory_item_id,
        qty_base: line.usage.qty_base,
        cogs_fils: line.usage.cogs_fils,
        usage_class: line.usage.usage_class,
      });
    }
  }
}

async function applyRevert(f: FakeDb, countId: string): Promise<void> {
  const rows = (f.tables.inventory_usage ?? []).filter(
    (r) => r.source_type === "count" && r.source_id === countId,
  );
  for (const row of rows) {
    const item = (f.tables.inventory_items ?? []).find(
      (r) => r.id === row.inventory_item_id,
    );
    if (!item) continue;
    await adjustStockDelta(
      f,
      {
        inventory_item_id: String(row.inventory_item_id),
        // Usage is positive for stock consumed, so putting it back is a plus.
        qty_delta: Number(row.qty_base),
        value_delta: Number(row.cogs_fils),
        unit_cost_fils: null,
        occurred_on: String(row.occurred_on),
      },
      countId,
      item,
      "count reverted",
    );
  }
  await f
    .from("inventory_usage")
    .delete()
    .eq("source_type", "count")
    .eq("source_id", countId);
}

async function adjustStockDelta(
  f: FakeDb,
  line: {
    inventory_item_id: string;
    qty_delta: number;
    value_delta: number;
    unit_cost_fils: number | null;
    occurred_on: string;
  },
  countId: string,
  item: Row,
  note = "reconciled to a physical count",
): Promise<void> {
  const qtyAfter = Number(item.stock_base_qty) + line.qty_delta;
  const valueAfter = Number(item.stock_value_fils) + line.value_delta;

  await f
    .from("inventory_items")
    .update({ stock_base_qty: qtyAfter, stock_value_fils: valueAfter })
    .eq("id", line.inventory_item_id);

  await f.from("inventory_cost_history").insert({
    inventory_item_id: line.inventory_item_id,
    occurred_on: line.occurred_on,
    source_type: "count",
    source_id: countId,
    qty_delta: line.qty_delta,
    value_delta: line.value_delta,
    qty_after: qtyAfter,
    value_after: valueAfter,
    avg_after: qtyAfter === 0 ? null : valueAfter / qtyAfter,
    unit_cost_fils: line.unit_cost_fils,
    note,
  });
}
