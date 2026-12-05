import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  recordPurchase,
  updatePurchase,
  cancelPurchase,
} from "./purchases";
import { listCostHistory } from "@/repositories/inventory-cost-history";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/** Milk: 1 case = 12 L = 12 000 ml base. */
function baseItem(over: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    name: "Milk",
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
    stock_base_qty: 0,
    stock_value_fils: 0,
    last_unit_cost_fils: 0,
    default_cost_fils: 0,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...over,
  };
}

const receive = (f: FakeDb, qty: number, unitCostFils: number, on: string) =>
  recordPurchase(
    db(f),
    {
      isPaid: false,
      purchasedOn: on,
      items: [
        { inventoryItemId: "item-1", purchaseQty: qty, unitCostFils },
      ],
    },
    OWNER,
    "approved",
  );

describe("every stock movement records how it moved the average", () => {
  /**
   * Nothing recorded this before. The average was derived on read from
   * `stock_value_fils / stock_base_qty` and every writer overwrote those two
   * columns in place, so an item's cost had no history at all — which is why
   * three items carry averages ABOVE their highest-ever purchase price and the
   * audit could not explain where they came from.
   */
  it("writes a row per receipt, with the position it left", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    await receive(f, 2, 500, "2026-07-05"); // 24 000 ml for 1.000 BHD

    const history = await listCostHistory(db(f), "item-1");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      sourceType: "purchase",
      occurredOn: "2026-07-05",
      qtyDelta: 24000,
      valueDeltaFils: 1000,
      qtyAfter: 24000,
      valueAfterFils: 1000,
      unitCostFils: 500,
    });
    // 1000 fils over 24 000 ml.
    expect(history[0].avgAfterFils).toBeCloseTo(1000 / 24000, 10);
  });

  it("shows a second receipt blending the average", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    await receive(f, 2, 500, "2026-07-05"); // 1000 / 24 000
    await receive(f, 2, 700, "2026-07-12"); // +1400 / +24 000

    const history = await listCostHistory(db(f), "item-1");
    expect(history.map((h) => h.qtyAfter)).toEqual([24000, 48000]);
    expect(history.map((h) => h.valueAfterFils)).toEqual([1000, 2400]);
    expect(history[1].avgAfterFils).toBeCloseTo(2400 / 48000, 10);
    // The owner can now see the move the second purchase caused, which is the
    // whole point: 0.0417 to 0.05 fils per ml.
    expect(history[1].avgAfterFils!).toBeGreaterThan(history[0].avgAfterFils!);
  });

  it("records a void as its own movement, not by erasing the receipt", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await receive(f, 2, 500, "2026-07-05");
    await cancelPurchase(db(f), purchase.id);

    const history = await listCostHistory(db(f), "item-1");
    // Two rows, not zero. Deleting the receipt would leave every later row's
    // position following from a movement that no longer exists.
    expect(history).toHaveLength(2);
    expect(history[1].sourceType).toBe("purchase_reverse");
    expect(history[1].qtyDelta).toBe(-24000);
    expect(history[1].valueDeltaFils).toBe(-1000);
    expect(history[1].qtyAfter).toBe(0);
    // No average of nothing — and emphatically not 0, which would read as
    // "this item is free" in the one column used to judge cost.
    expect(history[1].avgAfterFils).toBeNull();
  });

  it("keeps the chain intact when stock has gone negative", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await receive(f, 2, 500, "2026-07-05");
    // Everything sold.
    f.tables.inventory_items[0].stock_base_qty = 0;
    f.tables.inventory_items[0].stock_value_fils = 0;

    await cancelPurchase(db(f), purchase.id);

    const history = await listCostHistory(db(f), "item-1");
    const last = history[history.length - 1];
    expect(last.qtyAfter).toBe(-24000);
    expect(last.valueAfterFils).toBe(-1000);
    // A negative position has a real average: the rate the shortfall is carried
    // at, which is what the next receipt settles against.
    expect(last.avgAfterFils).toBeCloseTo(1000 / 24000, 10);
  });

  it("asks for an edit on one date, and writes no history of its own", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await receive(f, 2, 500, "2026-07-05");

    await updatePurchase(
      db(f),
      purchase.id,
      {
        isPaid: false,
        purchasedOn: "2026-07-05",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 600 }],
      },
      OWNER,
    );

    /*
     * The reversal and its replacement are written by
     * `update_purchase_with_effects`, in one transaction, under the item's row
     * lock. The service only names the date they share, so the position
     * between them is never read as somewhere the item actually sat for a day.
     *
     * That the resulting chain is `purchase / purchase_reverse / purchase`, in
     * that order, on that one date, and still reconciles with the item, is
     * asserted in `supabase/tests/purchase_edit.sql`. It cannot be asserted
     * here, and must not be: both rows get the same `created_at` inside one
     * transaction, so only real Postgres and `seq` can order them — the stub's
     * sort is stable and would pass whatever the schema said.
     */
    const args = f.rpcCalls.at(-1)!.args as Record<string, unknown>;
    expect(args.p_edited_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Only the receipt's own row, from `receive`. The edit added none.
    const history = await listCostHistory(db(f), "item-1");
    expect(history.map((h) => h.sourceType)).toEqual(["purchase"]);
  });

  it("the running chain reconciles across a mixed history", async () => {
    // The property the breakdown panel depends on. If it ever fails, the panel
    // is showing an average that does not follow from the movements above it.
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    await receive(f, 2, 500, "2026-07-05");
    await receive(f, 1, 700, "2026-07-12");
    const { purchase } = await receive(f, 3, 450, "2026-07-20");
    await cancelPurchase(db(f), purchase.id);

    const history = await listCostHistory(db(f), "item-1");
    let qty = 0;
    let value = 0;
    for (const row of history) {
      qty += row.qtyDelta;
      value += row.valueDeltaFils;
      expect(row.qtyAfter).toBe(qty);
      expect(row.valueAfterFils).toBe(value);
    }
    // And it agrees with the item itself, which is the real test.
    expect(qty).toBe(f.tables.inventory_items[0].stock_base_qty);
    expect(value).toBe(f.tables.inventory_items[0].stock_value_fils);
  });
});
