import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { recordWorkerPurchase, approvePurchase } from "./purchases";
import { recostItemFrom } from "./inventory-recost";
import { voidImport } from "./pos-import";

/**
 * The reported problem, end to end.
 *
 * A worker logs a delivery on 9 Aug. Stock does not land — only owner approval
 * does that. The 10 Aug POS file then sells 150 pieces the system thinks are
 * not there, so stock goes negative and the shortfall is costed at the stale
 * fallback rate. When the owner finally approves on 16 Aug, the goods land a
 * week late and that 10 Aug COGS stays wrong forever.
 *
 * Setting the real delivery date fixes it going forward; re-costing repairs
 * the days already recorded.
 */

const db = (f: FakeDb) => f as unknown as SupabaseClient;

const LIDS = "00000000-0000-0000-0000-0000000000l1";
const IMPORT_ID = "00000000-0000-0000-0000-00000000imp1";
const USAGE_ID = "00000000-0000-0000-0000-0000000000u1";

const DELIVERED_ON = "2026-08-09";
const SOLD_ON = "2026-08-10";

function lidsItem(over: Record<string, unknown> = {}) {
  return {
    id: LIDS,
    name: "8oz Lids",
    category: null,
    base_unit: "pc",
    stock_unit: "pc",
    base_per_stock: 1,
    purchase_unit: "pc",
    units_per_purchase: 1,
    expiry: "not_needed",
    tracks_open: false,
    shelf_life_days: null,
    open_life_days: null,
    min_base_qty: 0,
    max_base_qty: null,
    safety_days: 0,
    supplier_id: null,
    // The 10 Aug POS file already consumed 150 against an empty shelf: the
    // shortfall was costed at the stale 10 fils fallback.
    stock_base_qty: -150,
    stock_value_fils: -1500,
    last_unit_cost_fils: 10,
    default_cost_fils: 10,
    costing_method: "weighted_average",
    status: "approved",
    created_by: null,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    ...over,
  };
}

function seed(over: Record<string, unknown> = {}): FakeDb {
  const item = lidsItem(over);
  return makeFakeDb({
    inventory_items: [item],
    inventory_items_worker: [{ ...item }],
    purchases: [],
    purchase_items: [],
    recost_runs: [],
    cash_movements: [],
    inventory_counts: [],
    inventory_count_items: [],
    waste_logs: [],
    inventory_usage: [
      {
        id: USAGE_ID,
        occurred_on: SOLD_ON,
        source_type: "pos_import",
        source_id: IMPORT_ID,
        inventory_item_id: LIDS,
        product_id: null,
        product_group_id: null,
        product_group_name: "Menu",
        qty_base: 150,
        cogs_fils: 1500,
        usage_class: "sold",
        reclassified_from_id: null,
        reclass_note: null,
        reclassified_by: null,
        reclassified_at: null,
        created_at: "2026-08-10T00:00:00Z",
      },
    ],
    pos_imports: [
      {
        id: IMPORT_ID,
        report_type: "sales_by_item",
        branch: "Rush",
        report_date: SOLD_ON,
        file_name: "sales.xlsx",
        file_hash: "hash1",
        status: "processed",
        row_count: 1,
        inventory_deducted: true,
        // The frozen copy of the ORIGINAL, wrong cost. Voiding must not use it.
        deduction_details: {
          deductions: [
            { inventoryItemId: LIDS, baseQtyDeducted: 150, cogsFils: 1500 },
          ],
        },
      },
    ],
  });
}

/** Worker logs the delivery; owner approves it a week late at `unitCostFils`. */
async function deliverAndApproveLate(
  f: FakeDb,
  purchaseQty: number,
  unitCostFils: number,
  effectiveOn: string | undefined,
) {
  const { purchase } = await recordWorkerPurchase(
    db(f),
    {
      mode: "supplier_delivery",
      isPaid: false,
      purchasedOn: DELIVERED_ON,
      items: [{ inventoryItemId: LIDS, purchaseQty, unitCostFils: 0 }],
    },
    "worker-1",
  );

  const line = f.tables.purchase_items.find(
    (pi) => pi.purchase_id === purchase.id,
  )!;

  await approvePurchase(
    db(f),
    purchase.id,
    {
      items: [{ purchaseItemId: line.id as string, unitCostFils }],
      ...(effectiveOn ? { effectiveOn } : {}),
    },
    "owner-1",
  );

  return purchase.id;
}

const usageRow = (f: FakeDb) =>
  f.tables.inventory_usage.find((u) => u.id === USAGE_ID)!;
const item = (f: FakeDb) => f.tables.inventory_items.find((i) => i.id === LIDS)!;

describe("approving a delivery late", () => {
  it("re-prices the sales that happened in the gap", async () => {
    const f = seed();

    await deliverAndApproveLate(f, 200, 12, DELIVERED_ON);

    // 200 pc landed on 9 Aug at 12 fils, so the 10 Aug sale of 150 pc cost
    // 1800 fils — not the 1500 it was originally booked at.
    expect(Number(usageRow(f).cogs_fils)).toBe(1800);
    expect(Number(item(f).stock_base_qty)).toBe(50);
    expect(Number(item(f).stock_value_fils)).toBe(600);
  });

  it("changes only the cost — never the quantity, date, class or attribution", async () => {
    const f = seed();
    const before = { ...usageRow(f) };

    await deliverAndApproveLate(f, 200, 12, DELIVERED_ON);

    const after = usageRow(f);
    expect(Number(after.qty_base)).toBe(Number(before.qty_base));
    expect(after.occurred_on).toBe(before.occurred_on);
    expect(after.usage_class).toBe(before.usage_class);
    expect(after.source_type).toBe(before.source_type);
    expect(after.product_group_name).toBe(before.product_group_name);
    expect(Number(after.cogs_fils)).not.toBe(Number(before.cogs_fils));
  });

  it("defaults to the day the worker logged it, so the common case needs no thought", async () => {
    // The owner does not have to remember to set a date. Approving without one
    // books the stock on the worker's submission date — which is when the
    // goods actually turned up — rather than on the approval day.
    const f = seed();

    const id = await deliverAndApproveLate(f, 200, 12, undefined);

    expect(f.tables.purchases.find((p) => p.id === id)!.effective_on).toBe(
      DELIVERED_ON,
    );
    expect(Number(usageRow(f).cogs_fils)).toBe(1800);
  });

  it("still books stock on the approval day when nothing says otherwise", async () => {
    // A purchase whose own date is the approval day has no gap to correct.
    const f = seed();
    const { purchase } = await recordWorkerPurchase(
      db(f),
      {
        mode: "supplier_delivery",
        isPaid: false,
        items: [{ inventoryItemId: LIDS, purchaseQty: 200, unitCostFils: 0 }],
      },
      "worker-1",
    );
    const line = f.tables.purchase_items.find(
      (pi) => pi.purchase_id === purchase.id,
    )!;

    await approvePurchase(
      db(f),
      purchase.id,
      { items: [{ purchaseItemId: line.id as string, unitCostFils: 12 }] },
      "owner-1",
    );

    // The sale predates the receipt, so its cost is untouched.
    expect(Number(usageRow(f).cogs_fils)).toBe(1500);
  });

  it("records the delivery date on the purchase", async () => {
    const f = seed();

    const id = await deliverAndApproveLate(f, 200, 12, DELIVERED_ON);

    const purchase = f.tables.purchases.find((p) => p.id === id)!;
    expect(purchase.effective_on).toBe(DELIVERED_ON);
    // The system stamp is still when it actually landed here.
    expect(purchase.received_on).not.toBe(null);
  });
});

describe("re-costing is safe to repeat", () => {
  it("changes nothing on a second run", async () => {
    const f = seed();
    await deliverAndApproveLate(f, 200, 12, DELIVERED_ON);

    const corrected = Number(usageRow(f).cogs_fils);
    const value = Number(item(f).stock_value_fils);

    const result = await recostItemFrom(db(f), LIDS, DELIVERED_ON, {
      force: true,
    });

    expect(result.rowsTouched).toBe(0);
    expect(Number(usageRow(f).cogs_fils)).toBe(corrected);
    expect(Number(item(f).stock_value_fils)).toBe(value);
  });

  it("writes an audit row for every run", async () => {
    const f = seed();
    await deliverAndApproveLate(f, 200, 12, DELIVERED_ON);

    const runs = f.tables.recost_runs;
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.status === "completed")).toBe(true);
    expect(runs[0].from_date).toBe(DELIVERED_ON);
  });

  it("refuses to start while an earlier run is unfinished", async () => {
    const f = seed();
    f.tables.recost_runs.push({
      id: "run-stuck",
      inventory_item_id: LIDS,
      from_date: DELIVERED_ON,
      opening_base_qty: 0,
      opening_value_fils: 0,
      rows_touched: 0,
      status: "running",
      created_at: "2026-08-16T00:00:00Z",
    });

    const result = await recostItemFrom(db(f), LIDS, DELIVERED_ON, {
      force: true,
    });

    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBe("run_in_progress");
    // The stale cost is left alone rather than corrected from a broken basis.
    expect(Number(usageRow(f).cogs_fils)).toBe(1500);
  });

  it("does not reach back further than the automatic limit", async () => {
    const f = seed();

    const result = await recostItemFrom(db(f), LIDS, "2020-01-01");

    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBe("too_far_back");
  });
});

describe("voiding a POS import after a re-cost", () => {
  it("restores stock from the corrected ledger, not the frozen copy", async () => {
    const f = seed();
    await deliverAndApproveLate(f, 200, 12, DELIVERED_ON);

    // After the re-cost: 50 on hand worth 600, and the sale cost 1800.
    await voidImport(db(f), IMPORT_ID);

    // Undoing the sale must put back exactly what it took: the delivery alone.
    expect(Number(item(f).stock_base_qty)).toBe(200);
    expect(Number(item(f).stock_value_fils)).toBe(2400);
    // Reversing from deduction_details would have restored only 1500, leaving
    // the item 300 fils short and re-injecting the error.
    expect(
      f.tables.inventory_usage.filter((u) => u.source_id === IMPORT_ID).length,
    ).toBe(0);
  });
});
