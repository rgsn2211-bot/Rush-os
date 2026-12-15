import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { lastCountPlan } from "@/test-stubs/count-appliers";
import {
  submitCount,
  reviewCount,
  editCount,
  getCountWithItems,
  COUNT_PREVIEW_STALE,
} from "./inventory-count";
import { getInventoryItem } from "@/repositories/inventory-items";
import { listUsageBySource } from "@/repositories/inventory-usage";

/**
 * Correcting a count asks the database to do it in ONE transaction.
 *
 * It has two halves that must not come apart: take the old stock effect off,
 * then put the corrected one on. These used to be two round trips, so a failure
 * between them left a count still marked approved with its stock reverted and
 * its ledger rows gone — the shelf short by the whole original variance, and
 * nothing on the count to say so.
 *
 * Closing that window moved the arithmetic earlier: the plan is now computed
 * BEFORE the revert, against the position the revert will leave. These tests
 * assert that decision — that the correction goes as one call, that it carries
 * the post-revert position it was measured against, and that the line set
 * travels with it. That the database applies all of it or none, and re-checks
 * the position under row locks, is asserted on a real engine in
 * `supabase/tests/count_approval.sql` §8.
 */

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;
const COUNT_DAY = "2026-12-01";

/** 10 L of milk at 0.500 fils/ml, and 2 kg of beans at 3 fils/g. */
const base = {
  category: null,
  purchase_unit: "case",
  units_per_purchase: 12,
  expiry: "not_needed",
  tracks_open: false,
  shelf_life_days: null,
  open_life_days: null,
  min_base_qty: 0,
  max_base_qty: null,
  safety_days: 0,
  supplier_id: null,
  default_cost_fils: 0,
  costing_method: "weighted_average",
  status: "approved",
  created_by: OWNER,
};

const MILK = {
  ...base,
  id: "item-milk",
  name: "Fresh Milk",
  base_unit: "ml",
  stock_unit: "L",
  base_per_stock: 1000,
  stock_base_qty: 10_000,
  stock_value_fils: 5000,
  last_unit_cost_fils: 0.5,
};

const BEANS = {
  ...base,
  id: "item-beans",
  name: "House Beans",
  base_unit: "g",
  stock_unit: "kg",
  base_per_stock: 1000,
  stock_base_qty: 2000,
  stock_value_fils: 6000,
  last_unit_cost_fils: 3,
};

function seed() {
  const items = [MILK, BEANS];
  return makeFakeDb({
    inventory_items: items,
    inventory_items_worker: items.map((i) => ({ ...i })),
    inventory_cost_history: [
      {
        seq: 1,
        inventory_item_id: "item-milk",
        occurred_on: "2026-11-01",
        source_type: "opening",
        source_id: null,
        qty_delta: 10_000,
        value_delta: 5000,
        qty_after: 10_000,
        value_after: 5000,
        avg_after: 0.5,
        unit_cost_fils: null,
        note: null,
      },
      {
        seq: 2,
        inventory_item_id: "item-beans",
        occurred_on: "2026-11-01",
        source_type: "opening",
        source_id: null,
        qty_delta: 2000,
        value_delta: 6000,
        qty_after: 2000,
        value_after: 6000,
        avg_after: 3,
        unit_cost_fils: null,
        note: null,
      },
    ],
    inventory_usage: [],
    inventory_counts: [],
    inventory_count_items: [],
    purchases: [],
    purchase_items: [],
    waste_logs: [],
    cash_movements: [],
    profiles: [{ id: WORKER, display_name: "Sara" }],
  });
}

/** A count of `litres` of milk, approved. */
async function approvedCount(f: FakeDb, litres: number) {
  const count = await submitCount(
    db(f),
    {
      effectiveOn: COUNT_DAY,
      items: [{ inventoryItemId: "item-milk", countedStockQty: litres }],
    },
    WORKER,
  );
  await reviewCount(db(f), count.id, "approve", OWNER);
  return count.id;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("correcting an approved count is one transaction", () => {
  it("reverts and re-applies in a single call, not two", async () => {
    const f = seed();
    const countId = await approvedCount(f, 9);
    f.rpcCalls.length = 0;

    await editCount(
      db(f),
      countId,
      { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }] },
      OWNER,
    );

    // The window this closes: a revert that went on its own round trip.
    expect(f.rpcCalls.map((c) => c.fn)).toEqual(["apply_count_edit"]);

    const call = lastCountPlan(f)!;
    expect(call.countId).toBe(countId);
    expect(call.expectStatus).toBe("approved");
    expect(call.setStatus).toBe("approved");
    expect(call.reviewedBy).toBe(OWNER);
    expect(f.rpcCalls[0].args).toMatchObject({ p_revert_first: true });
  });

  it("measures the plan against the shelf the revert WILL leave", async () => {
    const f = seed();
    // 10 L on the books, counted at 9 — the shelf is now 9000 ml worth 4500.
    const countId = await approvedCount(f, 9);
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      9000,
    );

    await editCount(
      db(f),
      countId,
      { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }] },
      OWNER,
    );

    const [line] = lastCountPlan(f)!.lines;
    /*
     * The position it was computed against is the POST-revert one — 10,000 ml
     * worth 5000 — not the 9000/4500 the shelf showed when the plan was built.
     * The applier compares these to the locked row after reverting, so getting
     * them wrong is a refusal, not a silent mis-post.
     */
    expect(line.qty_before).toBe(10_000);
    expect(line.value_before).toBe(5000);
    // And the delta is measured from there: half a litre missing, not one and
    // a half.
    expect(line.qty_delta).toBe(-500);
    expect(line.value_delta).toBe(-250);

    // Which is where the shelf ends up.
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      9500,
    );
    const rows = await listUsageBySource(db(f), "count", countId);
    expect(rows.map((r) => [r.qtyBase, r.cogsFils])).toEqual([[500, 250]]);
  });

  it("carries the replacement line set, keeping the id of a line that survives", async () => {
    const f = seed();
    const countId = await approvedCount(f, 9);
    const before = await getCountWithItems(db(f), countId);
    const milkLineId = before!.items.find(
      (l) => l.inventoryItemId === "item-milk",
    )!.id;

    await editCount(
      db(f),
      countId,
      {
        items: [
          { inventoryItemId: "item-milk", countedStockQty: 9.5 },
          // An item the worker missed entirely.
          { inventoryItemId: "item-beans", countedStockQty: 1.8 },
        ],
      },
      OWNER,
    );

    const lines = f.rpcCalls[f.rpcCalls.length - 1].args
      .p_lines as Record<string, unknown>[];
    expect(lines).toHaveLength(2);

    const milk = lines.find((l) => l.inventory_item_id === "item-milk")!;
    // The surviving line keeps its identity, so anything referring to it still
    // resolves.
    expect(milk.id).toBe(milkLineId);
    expect(milk.counted_base_qty).toBe(9500);

    const beans = lines.find((l) => l.inventory_item_id === "item-beans")!;
    // The added line is named before it is inserted, because the plan applied
    // in the same transaction addresses lines by id.
    expect(typeof beans.id).toBe("string");
    expect(beans.id).not.toBe(milkLineId);
    // An item the owner adds snapshots the live on-hand as its expected amount.
    expect(beans.expected_base_qty).toBe(2000);
    expect(beans.counted_base_qty).toBe(1800);

    // Both are planned, so both move.
    expect((await getInventoryItem(db(f), "item-beans"))!.stockBaseQty).toBe(
      1800,
    );
  });

  it("corrects a pending count without reviewing it or touching stock", async () => {
    const f = seed();
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9 }],
      },
      WORKER,
    );
    f.rpcCalls.length = 0;

    await editCount(
      db(f),
      count.id,
      { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }] },
      OWNER,
    );

    const call = lastCountPlan(f)!;
    expect(call.expectStatus).toBe("needs_review");
    // Correcting is not reviewing: the status and the reviewer are left alone.
    expect(call.setStatus).toBeNull();
    expect(call.reviewedBy).toBeNull();
    expect(call.lines).toEqual([]);
    expect(f.rpcCalls[0].args).toMatchObject({ p_revert_first: false });

    const after = await getCountWithItems(db(f), count.id);
    expect(after!.status).toBe("needs_review");
    expect(after!.items[0].countedBaseQty).toBe(9500);
    // Stock is untouched until approval, as before.
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      10_000,
    );
  });

  it("keeps the fields the owner did not send, and clears the ones they did", async () => {
    const f = seed();
    const countId = await approvedCount(f, 9);
    await editCount(
      db(f),
      countId,
      {
        notes: "two bottles found behind the fridge",
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }],
      },
      OWNER,
    );

    // Omitted: the note stays, and so does the business date.
    await editCount(
      db(f),
      countId,
      { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.6 }] },
      OWNER,
    );
    let after = await getCountWithItems(db(f), countId);
    expect(after!.notes).toBe("two bottles found behind the fridge");
    expect(after!.effectiveOn).toBe(COUNT_DAY);

    // Sent as null: cleared. Absent and null are not the same thing.
    await editCount(
      db(f),
      countId,
      {
        notes: null,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9.6 }],
      },
      OWNER,
    );
    after = await getCountWithItems(db(f), countId);
    expect(after!.notes).toBeNull();
  });

  it("refuses a correction the database says is stale, and writes nothing", async () => {
    const f = seed();
    const countId = await approvedCount(f, 9);
    f.failRpc("apply_count_edit", "COUNT_PREVIEW_STALE: a delivery landed");

    await expect(
      editCount(
        db(f),
        countId,
        { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }] },
        OWNER,
      ),
    ).rejects.toThrow(COUNT_PREVIEW_STALE);

    // The refusal arrives before anything is written, because everything is
    // written by the one call that was refused.
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(
      9000,
    );
    const after = await getCountWithItems(db(f), countId);
    expect(after!.items[0].countedBaseQty).toBe(9000);
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(1);
  });
});

/**
 * A count's own recorded moment survives an edit that is not about it.
 *
 * The owner opens this form weeks later to fix a quantity. Writing `now()` into
 * `effective_at` then would turn "nobody wrote the time down" into "counted at
 * the moment I corrected it", and the same-day delivery question would start
 * answering itself from a fabrication. The engine-level proof is
 * `supabase/tests/count_order_atomicity.sql` case 7; this is the service deciding
 * which of the three things to ask for.
 */
describe("a count's recorded moment across an edit", () => {
  const AT = "2026-12-01T17:30:00.000Z"; // 20:30 in Bahrain on the count's day

  async function timedCount(f: FakeDb) {
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        effectiveAt: AT,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9 }],
      },
      WORKER,
    );
    await reviewCount(db(f), count.id, "approve", OWNER);
    return count.id;
  }

  it("leaves an unrecorded moment unrecorded", async () => {
    const f = seed();
    const countId = await approvedCount(f, 9);
    f.rpcCalls.length = 0;

    await editCount(
      db(f),
      countId,
      { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }] },
      OWNER,
    );

    expect(f.rpcCalls[0].args).toMatchObject({ p_set_effective_at: false });
    const row = f.tables.inventory_counts.find((c) => c.id === countId)!;
    // An explicit null and an absent column say the same thing here: nobody
    // recorded the moment, and the edit did not invent one.
    expect(row.effective_at ?? null).toBeNull();
  });

  it("leaves a recorded one alone", async () => {
    const f = seed();
    const countId = await timedCount(f);
    f.rpcCalls.length = 0;

    await editCount(
      db(f),
      countId,
      { items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }] },
      OWNER,
    );

    expect(f.rpcCalls[0].args).toMatchObject({ p_set_effective_at: false });
    expect(
      f.tables.inventory_counts.find((c) => c.id === countId)!.effective_at,
    ).toBe(AT);
  });

  it("writes a corrected one, and erases a wrong one on an explicit null", async () => {
    const f = seed();
    const countId = await timedCount(f);
    const corrected = "2026-12-01T11:00:00.000Z"; // 14:00 in Bahrain

    await editCount(
      db(f),
      countId,
      {
        effectiveAt: corrected,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }],
      },
      OWNER,
    );
    expect(
      f.tables.inventory_counts.find((c) => c.id === countId)!.effective_at,
    ).toBe(corrected);

    await editCount(
      db(f),
      countId,
      {
        effectiveAt: null,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }],
      },
      OWNER,
    );
    expect(
      f.tables.inventory_counts.find((c) => c.id === countId)!.effective_at,
    ).toBeNull();
  });

  it("refuses a corrected moment that lands on another day", async () => {
    const f = seed();
    const countId = await timedCount(f);
    f.rpcCalls.length = 0;

    await expect(
      editCount(
        db(f),
        countId,
        {
          // 09:00 Bahrain on the 2nd — a day the count does not report on.
          effectiveAt: "2026-12-02T06:00:00.000Z",
          items: [{ inventoryItemId: "item-milk", countedStockQty: 9.5 }],
        },
        OWNER,
      ),
    ).rejects.toThrow(/2026-12-01/);

    // And nothing was asked of the database: the service refuses the pair
    // before it builds a plan, so the UI is not the only thing checking.
    expect(f.rpcCalls).toHaveLength(0);
  });
});
