import type { FakeDb } from "./fake-supabase";

/**
 * Write what a count plan says, onto the fake tables.
 *
 * `rpc` in the fake Supabase is a recorder, for the reason written there: an
 * atomic operation re-implemented in TypeScript means tests passing against a
 * second copy of logic production never runs. These two are the narrow
 * exception, and the reason is mechanical rather than a change of mind.
 *
 * `editCount` is TWO transactions — revert, then re-apply — and the second
 * plan is computed from the position the first one left. A recorder cannot
 * represent that: the service would compute its re-apply plan from stock the
 * revert had not touched. So the applier has to be reachable while the service
 * runs, not replayed after it returns.
 *
 * What is emulated here is only the WRITING: the shelf, the ledger row, each
 * line's value, the usage rows, the status. The plan itself — which position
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

/** The arguments of the last `apply_count_approval` the service asked for. */
export function lastCountPlan(f: FakeDb): {
  countId: string;
  lines: PlanLine[];
  guard: Row | null;
  expectStatus: string;
  setStatus: string;
  reviewedBy: string | null;
} | null {
  const call = [...f.rpcCalls]
    .reverse()
    .find((c) => c.fn === "apply_count_approval");
  if (!call) return null;
  const args = call.args as Row;
  return {
    countId: String(args.p_count_id),
    lines: (args.p_lines as PlanLine[]) ?? [],
    guard: (args.p_guard as Row | null) ?? null,
    expectStatus: String(args.p_expect_status),
    setStatus: String(args.p_set_status),
    reviewedBy: args.p_reviewed_by === null ? null : String(args.p_reviewed_by),
  };
}

/**
 * The two count appliers the fake dispatches, by function name. Anything else
 * stays a pure recording.
 */
export const COUNT_APPLIERS: Record<
  string,
  (f: FakeDb, args: Row) => Promise<void>
> = {
  apply_count_approval: (f, args) => applyPlan(f, args),
  revert_count_stock: (f, args) =>
    applyRevert(f, String(args.p_count_id)),
};

async function applyPlan(f: FakeDb, args: Row): Promise<void> {
  const countId = String(args.p_count_id);
  const lines = (args.p_lines as PlanLine[]) ?? [];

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

  await f
    .from("inventory_counts")
    .update({
      status: String(args.p_set_status),
      reviewed_by: args.p_reviewed_by ?? null,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", countId);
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
