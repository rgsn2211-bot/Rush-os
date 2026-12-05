import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  applyRestatement,
  previewRestatement,
  reverseRestatement,
} from "./cost-restatement";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/** Condensed Milk: 1 can = 395 ml, costed at a wrong 10 fils/ml. */
function item(over: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    name: "Condensed Milk",
    category: null,
    base_unit: "ml",
    stock_unit: "can",
    base_per_stock: 395,
    purchase_unit: "can",
    units_per_purchase: 1,
    expiry: "not_needed",
    tracks_open: false,
    shelf_life_days: null,
    open_life_days: null,
    min_base_qty: 0,
    max_base_qty: null,
    safety_days: 0,
    supplier_id: null,
    stock_base_qty: 1000,
    stock_value_fils: 10000,
    last_unit_cost_fils: 10,
    default_cost_fils: 10,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...over,
  };
}

function usage(over: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    occurred_on: "2026-07-10",
    source_type: "pos_import",
    source_id: "imp-1",
    inventory_item_id: "item-1",
    product_id: null,
    product_group_id: null,
    product_group_name: null,
    qty_base: 100,
    cogs_fils: 1000,
    usage_class: "sold",
    original_cogs_fils: null,
    restated_cogs_fils: null,
    restatement_id: null,
    ...over,
  };
}

function restatement(over: Record<string, unknown> = {}) {
  return {
    id: "rst-1",
    seq: 1,
    inventory_item_id: "item-1",
    from_method: "weighted_average",
    to_method: "fixed",
    old_rate_fils: 10,
    new_rate_fils: 3,
    period_from: "2026-07-01",
    period_to: "2026-07-31",
    status: "applied",
    set_item_fixed: false,
    prev_method: null,
    prev_default_cost: null,
    note: null,
    created_by: OWNER,
    created_at: "2026-08-01T00:00:00Z",
    applied_at: "2026-08-01T00:00:00Z",
    reversed_at: null,
    ...over,
  };
}

/**
 * The restatement itself happens inside `apply_cost_restatement` and
 * `reverse_cost_restatement`, so what the DATABASE does — the write-once
 * original cost, overlapping restatements composing, the middle of three
 * reversed, a full reversal landing on the original to the fil, the trigger
 * catching late imports — is asserted in `supabase/tests/cost_restatement.sql`.
 *
 * What is asserted here is what the SERVICE decided: the preview arithmetic the
 * owner approves from, the resolution of "all history" into real dates, and the
 * refusal to apply over an existing restatement until the owner has said so.
 */
describe("previewRestatement — what the owner approves from", () => {
  it("shows the change per month, and the variance as one figure", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [
        usage({ occurred_on: "2026-07-10", qty_base: 100, cogs_fils: 1000 }),
        usage({ occurred_on: "2026-07-20", qty_base: 50, cogs_fils: 500 }),
        usage({ occurred_on: "2026-08-10", qty_base: 200, cogs_fils: 2000 }),
      ],
    });

    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 3,
      periodFrom: "2026-07-01",
      periodTo: "2026-08-31",
    });

    expect(p.rowCount).toBe(3);
    expect(p.qtyBase).toBe(350);
    expect(p.originalCogsFils).toBe(3500);
    expect(p.restatedCogsFils).toBe(1050); // 350 x 3
    // ΔCOGS, ΔGross profit and ΔNet profit are all this one number.
    expect(p.varianceFils).toBe(2450);
    expect(p.byMonth.map((m) => m.month)).toEqual(["2026-07", "2026-08"]);
    expect(p.byMonth[0]).toMatchObject({
      qtyBase: 150,
      originalCogsFils: 1500,
      restatedCogsFils: 450,
      varianceFils: 1050,
    });
    expect(p.byMonth[1].varianceFils).toBe(1400);
  });

  it("covers the last day of the period", async () => {
    // The repository reads [from, to) and a restatement covers [from, to], so a
    // preview that forgot the extra day would describe fewer rows than the
    // apply would touch — and the owner would approve the wrong figure.
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage({ occurred_on: "2026-07-31" })],
    });
    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 3,
      periodFrom: "2026-07-01",
      periodTo: "2026-07-31",
    });
    expect(p.rowCount).toBe(1);
  });

  it("splits the variance between COGS and losses", async () => {
    // They land in different places on the Profit page, and a single blended
    // figure would hide which one moved.
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [
        usage({ source_type: "pos_import", qty_base: 100, cogs_fils: 1000 }),
        usage({ source_type: "waste", qty_base: 10, cogs_fils: 100 }),
        usage({ source_type: "count", qty_base: -20, cogs_fils: -200 }),
      ],
    });
    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 3,
      periodFrom: "2026-07-01",
      periodTo: "2026-07-31",
    });
    expect(p.posCogsVarianceFils).toBe(1000 - 300);
    // Waste 100 -> 30 saves 70; the overage -200 -> -60 costs 140 back.
    expect(p.lossesVarianceFils).toBe(70 - 140);
    expect(p.varianceFils).toBe(p.posCogsVarianceFils + p.lossesVarianceFils);
  });

  it("resolves 'all history' to the item's first consumption and today", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [
        usage({ occurred_on: "2026-07-05" }),
        usage({ occurred_on: "2026-09-15" }),
      ],
    });
    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 3,
    });
    // A stored "null means everything" would quietly widen every time a row
    // arrived with an older report date.
    expect(p.periodFrom).toBe("2026-07-05");
    expect(p.periodTo).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p.rowCount).toBe(2);
  });

  it("measures the variance against the ORIGINAL basis, not the current one", async () => {
    // Already restated once, 1000 -> 300. Restating again to 5 fils/ml must
    // report the change against the 1000 it actually cost.
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [
        usage({
          qty_base: 100,
          cogs_fils: 1000,
          original_cogs_fils: 1000,
          restated_cogs_fils: 300,
          restatement_id: "rst-1",
        }),
      ],
      cost_restatements: [restatement({ period_to: "2026-07-05" })],
    });
    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 5,
      periodFrom: "2026-07-01",
      periodTo: "2026-07-31",
    });
    expect(p.originalCogsFils).toBe(1000);
    expect(p.restatedCogsFils).toBe(500);
    // Against the CURRENT basis the change is only 300 -> 500; against the
    // original it is 1000 -> 500, which is what the Profit page reconciles.
    expect(p.varianceFils).toBe(-200);
  });

  it("names the applied restatements it would collide with", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage({ occurred_on: "2026-07-20" })],
      cost_restatements: [
        restatement({ id: "a", period_from: "2026-07-01", period_to: "2026-07-10" }),
        restatement({ id: "b", seq: 2, period_from: "2026-09-01", period_to: "2026-09-30" }),
        // Reversed, so not in force and not a collision.
        restatement({ id: "c", seq: 3, period_from: "2026-07-15", period_to: "2026-07-25", status: "reversed" }),
      ],
    });
    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 3,
      periodFrom: "2026-07-05",
      periodTo: "2026-07-31",
    });
    expect(p.overlaps.map((o) => o.restatement.id)).toEqual(["a"]);
    expect(p.overlaps[0].overlap).toEqual({
      periodFrom: "2026-07-05",
      periodTo: "2026-07-10",
    });
    expect(p.overlaps[0].narrowTo).toBe("2026-07-11");
  });

  it("shows what the new rate does to every product using the item", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage()],
      products: [
        { id: "p1", name: "Spanish Latte", price_fils: 1800, group_id: null, status: "approved" },
        { id: "p2", name: "Americano", price_fils: 1200, group_id: null, status: "approved" },
      ],
      recipe_ingredients: [
        { id: "ri1", product_id: "p1", inventory_item_id: "item-1", qty_base: 30, created_at: "2026-07-01" },
        { id: "ri2", product_id: "p2", inventory_item_id: "other", qty_base: 5, created_at: "2026-07-01" },
      ],
    });
    const p = await previewRestatement(db(f), {
      inventoryItemId: "item-1",
      newRateFils: 3,
      periodFrom: "2026-07-01",
      periodTo: "2026-07-31",
    });
    // Only the product that uses it — not a read of every recipe on the menu.
    expect(p.products).toHaveLength(1);
    expect(p.products[0]).toMatchObject({
      name: "Spanish Latte",
      qtyBase: 30,
      oldLineCostFils: 300, // 30 x 10
      newLineCostFils: 90, // 30 x 3
      deltaFils: -210,
    });
  });

  it("refuses a negative rate", async () => {
    const f = makeFakeDb({ inventory_items: [item()], inventory_usage: [usage()] });
    await expect(
      previewRestatement(db(f), { inventoryItemId: "item-1", newRateFils: -1 }),
    ).rejects.toThrow(/negative/);
  });

  it("refuses a period that ends before it starts", async () => {
    const f = makeFakeDb({ inventory_items: [item()], inventory_usage: [usage()] });
    await expect(
      previewRestatement(db(f), {
        inventoryItemId: "item-1",
        newRateFils: 3,
        periodFrom: "2026-07-31",
        periodTo: "2026-07-01",
      }),
    ).rejects.toThrow(/ends before it starts/);
  });
});

describe("applyRestatement — one atomic request, after the owner has decided", () => {
  it("asks for one restatement with the resolved period", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage()],
    });
    f.returnRpc("apply_cost_restatement", "rst-new");

    const id = await applyRestatement(
      db(f),
      {
        inventoryItemId: "item-1",
        newRateFils: 2.972,
        periodFrom: "2026-07-01",
        periodTo: "2026-07-31",
        note: "the owner's own estimate",
      },
      OWNER,
    );

    expect(id).toBe("rst-new");
    expect(f.rpcCalls).toHaveLength(1);
    expect(f.rpcCalls[0]).toEqual({
      fn: "apply_cost_restatement",
      args: {
        p_item_id: "item-1",
        p_from_method: "weighted_average",
        p_to_method: "fixed",
        p_old_rate_fils: 10,
        // Fractional, and sent as such: rounding the RATE to 3 would be a 1%
        // error here and an 85% error on milk at 0.54 fils/ml.
        p_new_rate_fils: 2.972,
        p_period_from: "2026-07-01",
        p_period_to: "2026-07-31",
        p_note: "the owner's own estimate",
        p_set_item_fixed: false,
        p_actor: OWNER,
      },
    });
  });

  it("makes no write of its own — the whole restatement is the one call", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage()],
    });
    f.returnRpc("apply_cost_restatement", "rst-new");
    await applyRestatement(
      db(f),
      { inventoryItemId: "item-1", newRateFils: 3, periodFrom: "2026-07-01", periodTo: "2026-07-31" },
      OWNER,
    );
    // If any of these moved, part of the correction escaped the transaction and
    // can half-apply.
    expect(f.tables.inventory_usage[0].restated_cogs_fils).toBeNull();
    expect(f.tables.inventory_items[0].costing_method).toBe("weighted_average");
    expect(f.tables.cost_restatements ?? []).toHaveLength(0);
  });

  it("refuses to overwrite an existing restatement until the owner says so", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage({ occurred_on: "2026-07-20" })],
      cost_restatements: [
        restatement({ period_from: "2026-07-01", period_to: "2026-07-10" }),
      ],
    });

    await expect(
      applyRestatement(
        db(f),
        { inventoryItemId: "item-1", newRateFils: 3, periodFrom: "2026-07-05", periodTo: "2026-07-31" },
        OWNER,
      ),
    ).rejects.toThrow(/already has a restatement|2026-07-11/);
    // Nothing was asked of the database: the owner has a decision to make.
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("proceeds once the owner accepts that this one wins over the shared days", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage({ occurred_on: "2026-07-20" })],
      cost_restatements: [
        restatement({ period_from: "2026-07-01", period_to: "2026-07-10" }),
      ],
    });
    f.returnRpc("apply_cost_restatement", "rst-new");

    await applyRestatement(
      db(f),
      {
        inventoryItemId: "item-1",
        newRateFils: 3,
        periodFrom: "2026-07-05",
        periodTo: "2026-07-31",
        acceptOverlap: true,
      },
      OWNER,
    );
    expect(f.rpcCalls).toHaveLength(1);
  });

  it("narrowing the period removes the collision without a decision", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage({ occurred_on: "2026-07-20" })],
      cost_restatements: [
        restatement({ period_from: "2026-07-01", period_to: "2026-07-10" }),
      ],
    });
    f.returnRpc("apply_cost_restatement", "rst-new");

    await applyRestatement(
      db(f),
      { inventoryItemId: "item-1", newRateFils: 3, periodFrom: "2026-07-11", periodTo: "2026-07-31" },
      OWNER,
    );
    expect(f.rpcCalls).toHaveLength(1);
  });

  it("refuses a period with nothing consumed in it", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage({ occurred_on: "2026-07-10" })],
    });
    await expect(
      applyRestatement(
        db(f),
        { inventoryItemId: "item-1", newRateFils: 3, periodFrom: "2026-12-01", periodTo: "2026-12-31" },
        OWNER,
      ),
    ).rejects.toThrow(/nothing to restate/);
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("passes the forward-costing choice through", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage()],
    });
    f.returnRpc("apply_cost_restatement", "rst-new");
    await applyRestatement(
      db(f),
      {
        inventoryItemId: "item-1",
        newRateFils: 3,
        periodFrom: "2026-07-01",
        periodTo: "2026-07-31",
        setItemFixed: true,
      },
      OWNER,
    );
    expect(f.rpcCalls[0].args).toMatchObject({ p_set_item_fixed: true });
  });

  it("surfaces a failed apply instead of reporting success", async () => {
    const f = makeFakeDb({
      inventory_items: [item()],
      inventory_usage: [usage()],
    });
    f.failRpc("apply_cost_restatement", "Inventory item not found");
    await expect(
      applyRestatement(
        db(f),
        { inventoryItemId: "item-1", newRateFils: 3, periodFrom: "2026-07-01", periodTo: "2026-07-31" },
        OWNER,
      ),
    ).rejects.toThrow(/not found/);
  });
});

describe("reverseRestatement", () => {
  it("asks for one atomic reversal", async () => {
    const f = makeFakeDb({ cost_restatements: [restatement()] });
    await reverseRestatement(db(f), "rst-1", OWNER);
    expect(f.rpcCalls).toEqual([
      { fn: "reverse_cost_restatement", args: { p_id: "rst-1", p_actor: OWNER } },
    ]);
  });

  it("refuses one that is already reversed", async () => {
    const f = makeFakeDb({
      cost_restatements: [restatement({ status: "reversed" })],
    });
    await expect(reverseRestatement(db(f), "rst-1", OWNER)).rejects.toThrow(
      /not applied/,
    );
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("reports a missing one rather than silently doing nothing", async () => {
    const f = makeFakeDb({ cost_restatements: [] });
    await expect(reverseRestatement(db(f), "nope", OWNER)).rejects.toThrow(
      /not found/,
    );
  });
});
