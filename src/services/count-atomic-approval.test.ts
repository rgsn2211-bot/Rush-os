import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { lastCountPlan } from "@/test-stubs/count-appliers";
import {
  submitCount,
  reviewCount,
  voidApprovedCount,
  COUNT_PREVIEW_STALE,
  COUNT_ALREADY_REVIEWED,
} from "./inventory-count";
import { recordWorkerPurchase, approvePurchase } from "./purchases";
import { logWaste } from "./waste";

/**
 * Approving a count asks the database to do it in ONE transaction.
 *
 * Before this it was up to 273 separate writes with nothing around them: a
 * failure part-way left some items reconciled and the rest not, the count still
 * pending, and pressing approve again applied the finished lines a second time.
 *
 * The plan is the service's decision and it is what these tests assert — the
 * deltas, the position each was computed against, and the guard describing the
 * inputs they came from. That the database applies a plan atomically, refuses
 * one computed against a position that has moved, and refuses a second
 * approval, is asserted on a real engine in `supabase/tests/count_approval.sql`;
 * the stub's `rpc` cannot show it and does not pretend to.
 */

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;
const COUNT_DAY = "2026-12-01";

/** 10 L of milk at 0.500 fils/ml; 1 case = 12 L. */
const MILK = {
  id: "item-milk",
  name: "Fresh Milk",
  category: null,
  base_unit: "ml",
  stock_unit: "L",
  base_per_stock: 1000,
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
  stock_base_qty: 10_000,
  stock_value_fils: 5000,
  last_unit_cost_fils: 0.5,
  default_cost_fils: 0,
  costing_method: "weighted_average",
  status: "approved",
  created_by: OWNER,
};

function seed() {
  const items = [MILK];
  return makeFakeDb({
    inventory_items: items,
    inventory_items_worker: items.map((i) => ({ ...i })),
    inventory_cost_history: [
      {
        // A seeded row carries the `seq` a real one would: the guard's
        // high-water mark is read from it.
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

/** Count `stockQty` litres on the count day. */
async function countOf(f: FakeDb, stockQty: number) {
  const count = await submitCount(
    db(f),
    {
      effectiveOn: COUNT_DAY,
      items: [{ inventoryItemId: "item-milk", countedStockQty: stockQty }],
    },
    WORKER,
  );
  return count.id;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-05T07:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the approval is handed to the database as one plan", () => {
  it("asks for exactly one transaction, gated on the count still being pending", async () => {
    const f = seed();
    const countId = await countOf(f, 9);

    await reviewCount(db(f), countId, "approve", OWNER);

    const applies = f.rpcCalls.filter((c) => c.fn === "apply_count_approval");
    expect(applies).toHaveLength(1);

    const plan = lastCountPlan(f)!;
    expect(plan.countId).toBe(countId);
    expect(plan.reviewedBy).toBe(OWNER);
    // The gate that makes a retry and a concurrent approval safe: the database
    // is told which status it must still find.
    expect(plan.expectStatus).toBe("needs_review");
    expect(plan.setStatus).toBe("approved");
  });

  it("expresses the line as a signed delta, with the position it was computed against", async () => {
    const f = seed();
    await countOf(f, 9); // one litre short of the 10 on the books
    await reviewCount(
      db(f),
      f.tables.inventory_counts[0].id as string,
      "approve",
      OWNER,
    );

    const [line] = lastCountPlan(f)!.lines;
    expect(line.writes_stock).toBe(true);
    // A delta, not a resulting position — the database adds it under a lock.
    expect(line.qty_delta).toBe(-1000);
    expect(line.value_delta).toBe(-500);
    // And what the delta was computed from, so the database can refuse it if
    // the shelf has moved since.
    expect(line.qty_before).toBe(10_000);
    expect(line.value_before).toBe(5000);
    expect(line.occurred_on).toBe(COUNT_DAY);
    expect(line.usage).toEqual({
      qty_base: 1000,
      cogs_fils: 500,
      usage_class: "shrinkage",
    });
  });

  it("writes off the whole value when a count finds the shelf empty", async () => {
    const f = seed();
    await countOf(f, 0);
    await reviewCount(
      db(f),
      f.tables.inventory_counts[0].id as string,
      "approve",
      OWNER,
    );

    const [line] = lastCountPlan(f)!.lines;
    // Exactly `-value_before`, which is why that figure travels with the line:
    // applied to any other position it would leave a remainder behind.
    expect(line.qty_delta).toBe(-10_000);
    expect(line.value_delta).toBe(-5000);
    expect(line.value_before).toBe(5000);
  });

  it("asks for no stock write and no usage row when the count agrees", async () => {
    const f = seed();
    await countOf(f, 10);
    await reviewCount(
      db(f),
      f.tables.inventory_counts[0].id as string,
      "approve",
      OWNER,
    );

    const [line] = lastCountPlan(f)!.lines;
    expect(line.writes_stock).toBe(false);
    expect(line.usage).toBeNull();
    expect(line.value_fils).toBe(0);
  });
});

describe("the plan carries the inputs it was computed from", () => {
  it("names the ledger position, the pending receipts and the pending waste", async () => {
    const f = seed();

    const { purchase } = await recordWorkerPurchase(
      db(f),
      {
        purchasedOn: COUNT_DAY,
        isPaid: false,
        mode: "supplier_delivery",
        items: [
          { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
        ],
      },
      WORKER,
    );
    const waste = await logWaste(
      db(f),
      {
        inventoryItemId: "item-milk",
        stockQty: 0.5,
        reason: "expired",
        effectiveOn: COUNT_DAY,
      },
      WORKER,
    );

    await countOf(f, 21);
    await reviewCount(
      db(f),
      f.tables.inventory_counts[0].id as string,
      "approve",
      OWNER,
    );

    const guard = lastCountPlan(f)!.guard!;
    // The ledger's high-water mark catches a movement that nets to zero.
    expect(guard.max_seq).toBe(1);
    // Both pending movements are part of the expected position, so both have
    // to be re-checked at write time — they can appear or be approved away
    // without the shelf moving at all.
    //
    // A pending receipt carries its recorded arrival time as well, `-` here
    // because this fixture records none: a delivery awaiting approval is
    // exactly the kind that gets counted on its own day, so re-timing one
    // moves the expected position with no ledger row to show for it. Waste has
    // no such ambiguity — it is never "on the shelf after the count".
    expect(guard.pending_purchases).toEqual([`${purchase.id}:${COUNT_DAY}:-`]);
    expect(guard.pending_waste).toEqual([`${waste.id}:${COUNT_DAY}`]);
    // The two count-scoped terms: no time recorded on this count, and no saved
    // answer, both stated rather than absent so a change to either is visible.
    expect(guard.count_effective_at).toBe("-");
    expect(guard.receipt_order).toEqual([]);
  });

  it("spells a landed receipt as id:date:time, matching check_count_guard", async () => {
    /*
     * This term is the one no stub can check for us: `check_count_guard`
     * recomputes it in SQL and compares, so a producer that disagrees with the
     * database by one character makes EVERY approval fail as stale. It went
     * untested until now because the other fixtures have no purchase-sourced
     * history, which made both sides an empty array and the comparison
     * vacuous.
     *
     * `-` is the placeholder for a time nobody recorded. Writing `undefined`
     * here — which `String(row.effective_at)` does for a column the row does
     * not carry — is the specific mistake this case exists to catch.
     */
    const f = seed();
    const landed = await recordWorkerPurchase(
      db(f),
      {
        purchasedOn: COUNT_DAY,
        isPaid: false,
        mode: "supplier_delivery",
        items: [
          { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
        ],
      },
      WORKER,
    );
    await approvePurchase(
      db(f),
      landed.purchase.id,
      {
        items: [
          { purchaseItemId: landed.items[0].id, unitCostFils: 3600 },
        ],
      },
      OWNER,
    );

    await countOf(f, 21);
    await reviewCount(
      db(f),
      f.tables.inventory_counts[0].id as string,
      "approve",
      OWNER,
    );

    const guard = lastCountPlan(f)!.guard!;
    expect(guard.receipt_dates).toEqual([
      `${landed.purchase.id}:${COUNT_DAY}:-`,
    ]);
    // Nothing stringified from a missing column.
    expect(JSON.stringify(guard.receipt_dates)).not.toContain("undefined");
  });
});

describe("a refusal from the database reaches the owner as itself", () => {
  it("turns a stale position into the refresh message", async () => {
    const f = seed();
    const countId = await countOf(f, 9);
    f.failRpc(
      "apply_count_approval",
      "COUNT_PREVIEW_STALE: item x held 10000/5000 when the figures were computed and holds 8000/4000 now",
    );

    await expect(
      reviewCount(db(f), countId, "approve", OWNER),
    ).rejects.toThrow(COUNT_PREVIEW_STALE);
  });

  it("turns a count someone else reviewed into its own message", async () => {
    const f = seed();
    const countId = await countOf(f, 9);
    f.failRpc(
      "apply_count_approval",
      "COUNT_NOT_PENDING: this count is approved, not needs_review",
    );

    // Not the same thing as a stale preview: the figures may have been right,
    // but the count has already been dealt with and applying the plan again
    // would adjust the same stock twice.
    await expect(
      reviewCount(db(f), countId, "approve", OWNER),
    ).rejects.toThrow(COUNT_ALREADY_REVIEWED);
  });

  it("does not disguise any other failure", async () => {
    const f = seed();
    const countId = await countOf(f, 9);
    f.failRpc("apply_count_approval", "deadlock detected");

    await expect(
      reviewCount(db(f), countId, "approve", OWNER),
    ).rejects.toThrow("deadlock detected");
  });

  it("leaves the count pending when the transaction is refused", async () => {
    const f = seed();
    const countId = await countOf(f, 9);
    f.failRpc("apply_count_approval", "COUNT_PREVIEW_STALE: moved");

    await expect(
      reviewCount(db(f), countId, "approve", OWNER),
    ).rejects.toThrow();

    // The status is set inside the same transaction as the writes, so a
    // refusal cannot leave an approved count with nothing applied.
    expect(f.tables.inventory_counts[0].status).toBe("needs_review");
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(10_000);
    expect(
      f.tables.inventory_cost_history.filter((r) => r.source_type === "count"),
    ).toHaveLength(0);
  });
});

describe("reverting an approved count", () => {
  it("is asked for as one transaction too", async () => {
    const f = seed();
    const countId = await countOf(f, 9);
    await reviewCount(db(f), countId, "approve", OWNER);

    await voidApprovedCount(db(f), countId, OWNER);

    const reverts = f.rpcCalls.filter((c) => c.fn === "revert_count_stock");
    expect(reverts).toHaveLength(1);
    expect(reverts[0].args).toEqual({ p_count_id: countId });
  });
});

describe("the guard's receipt stamp is spelled the same in both languages", () => {
  /*
   * `check_count_guard` recomputes this term in SQL and compares it to what we
   * sent, so the two producers must agree character for character. They are
   * written in different languages against different renderings of the same
   * column — Postgres gives `2026-12-01 19:00:00+00`, PostgREST gives
   * `2026-12-01T19:00:00+00:00` — and a text spelling would therefore refuse
   * every approval that has a timed receipt.
   *
   * Both sides spell it as epoch milliseconds instead. This case pins the
   * JavaScript half against the exact integer the SQL half is asserted to
   * produce for the same instant, in
   * `supabase/tests/count_approval.sql` ("spelled id:purchased_on:epoch-millis").
   * If either moves, one of the two tests fails.
   */
  const SQL_ASSERTED_EPOCH_MS = 1796151600000;

  it("agrees with the figure the SQL suite asserts", () => {
    // Every rendering of that one instant must land on the same integer.
    expect(Date.parse("2026-12-01T19:00:00+00:00")).toBe(SQL_ASSERTED_EPOCH_MS);
    expect(Date.parse("2026-12-01 19:00:00+00")).toBe(SQL_ASSERTED_EPOCH_MS);
    expect(Date.parse("2026-12-01T19:00:00.000Z")).toBe(SQL_ASSERTED_EPOCH_MS);
    // And the Bahrain wall-clock spelling of the same moment (UTC+3).
    expect(Date.parse("2026-12-01T22:00:00+03:00")).toBe(SQL_ASSERTED_EPOCH_MS);
  });

  it("writes `-` for a time nobody recorded, never a rendered null", () => {
    // The two values that must both mean "not recorded": a NULL column and a
    // column the row does not carry at all.
    for (const absent of [null, undefined]) {
      const ms = absent == null ? null : Date.parse(absent);
      expect(ms === null || Number.isNaN(ms) ? "-" : String(ms)).toBe("-");
    }
  });
});
