import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { recordPurchase, updatePurchase } from "./purchases";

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

async function approvedCashPurchase(f: FakeDb) {
  return recordPurchase(
    db(f),
    {
      isPaid: true,
      paidMethod: "cash",
      items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
    },
    OWNER,
    "approved",
  );
}

/**
 * `updatePurchase` now asks the database for one atomic edit.
 *
 * Un-landing the old lines, deleting the payment, replacing the lines, updating
 * the header, re-landing the new lines and re-posting the payment all happen
 * inside `update_purchase_with_effects`, so what the DATABASE does — the stock
 * arithmetic, the cost-history pair, the payment movement, and above all a
 * failure part-way leaving nothing changed — is asserted in
 * `supabase/tests/purchase_edit.sql`.
 *
 * What is left to assert here is what the SERVICE decided: the unit conversion,
 * the line and total arithmetic, which dates go where, and that it makes
 * exactly ONE write call instead of seventeen.
 */
describe("updatePurchase — one atomic request", () => {
  it("converts the corrected lines and asks for one edit", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    const before = f.rpcCalls.length;

    await updatePurchase(
      db(f),
      purchase.id,
      {
        isPaid: true,
        paidMethod: "cash",
        purchasedOn: "2026-07-10",
        items: [{ inventoryItemId: "item-1", purchaseQty: 3, unitCostFils: 600 }],
      },
      OWNER,
    );

    const calls = f.rpcCalls.slice(before);
    expect(calls).toHaveLength(1);
    expect(calls[0].fn).toBe("update_purchase_with_effects");
    expect(calls[0].args).toMatchObject({
      p_purchase_id: purchase.id,
      p_purchased_on: "2026-07-10",
      p_is_paid: true,
      p_paid_method: "cash",
      p_due_date: null,
      // 3 cases x 600 fils each. The conversion to base units stays in the
      // service: 3 x 12 cases/L x 1000 ml/L = 36 000 ml.
      p_total_fils: 1800,
      p_lines: [
        {
          inventory_item_id: "item-1",
          purchase_qty: 3,
          base_qty: 36000,
          unit_cost_fils: 600,
          line_total_fils: 1800,
          expiry_date: null,
        },
      ],
      p_actor: OWNER,
    });
  });

  it("makes no write of its own — the whole edit is the one call", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    const stockBefore = f.tables.inventory_items[0].stock_base_qty;
    const linesBefore = f.tables.purchase_items.length;
    const paymentsBefore = (f.tables.cash_movements ?? []).length;

    await updatePurchase(
      db(f),
      purchase.id,
      {
        isPaid: true,
        paidMethod: "cash",
        items: [{ inventoryItemId: "item-1", purchaseQty: 3, unitCostFils: 600 }],
      },
      OWNER,
    );

    // Nothing moved outside the transaction. If any of these changed, part of
    // the edit escaped the function and can half-apply again.
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(stockBefore);
    expect(f.tables.purchase_items).toHaveLength(linesBefore);
    expect(f.tables.cash_movements ?? []).toHaveLength(paymentsBefore);
    expect(f.tables.inventory_cost_history ?? []).toHaveLength(1);
  });

  it("switching to unpaid sends no method, no payment date and the due date", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    const before = f.rpcCalls.length;

    await updatePurchase(
      db(f),
      purchase.id,
      {
        isPaid: false,
        dueDate: "2026-08-01",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
      },
      OWNER,
    );

    expect(f.rpcCalls.slice(before)[0].args).toMatchObject({
      p_is_paid: false,
      p_paid_method: null,
      p_paid_on: null,
      p_due_date: "2026-08-01",
    });
  });

  it("keeps the payment date when the money moved, not the delivery date", async () => {
    // Arrears: delivered in August, paid in November. Backdating the cash to
    // the delivery is what put 865.000 BHD of November payments into August
    // and September periods before B2-5.
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      {
        isPaid: false,
        purchasedOn: "2026-08-16",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
      },
      OWNER,
      "approved",
    );
    const before = f.rpcCalls.length;

    await updatePurchase(
      db(f),
      purchase.id,
      {
        isPaid: true,
        paidMethod: "bank",
        paidOn: "2026-11-09",
        purchasedOn: "2026-08-16",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
      },
      OWNER,
    );

    expect(f.rpcCalls.slice(before)[0].args).toMatchObject({
      p_purchased_on: "2026-08-16",
      p_paid_on: "2026-11-09",
      p_paid_method: "bank",
    });
  });

  it("sends one date for the reversal and the replacement", async () => {
    // Today, not the receipt date: the stock changes today, and backdating the
    // pair would make every daily position since the receipt wrong.
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    const before = f.rpcCalls.length;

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

    const args = f.rpcCalls.slice(before)[0].args as Record<string, unknown>;
    expect(args.p_edited_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(args.p_edited_on).not.toBe("2026-07-05");
  });

  it("refuses to mark it paid without saying how — before asking for anything", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    const before = f.rpcCalls.length;

    await expect(
      updatePurchase(
        db(f),
        purchase.id,
        {
          isPaid: true,
          items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
        },
        OWNER,
      ),
    ).rejects.toThrow(/cash or bank transfer/);

    // Checked before the call, so a refused edit never reaches the database.
    expect(f.rpcCalls.slice(before)).toHaveLength(0);
  });

  it("refuses to edit a voided purchase", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    f.tables.purchases[0].status = "voided";
    const before = f.rpcCalls.length;

    await expect(
      updatePurchase(
        db(f),
        purchase.id,
        {
          isPaid: false,
          items: [{ inventoryItemId: "item-1", purchaseQty: 1, unitCostFils: 100 }],
        },
        OWNER,
      ),
    ).rejects.toThrow(/voided/);
    expect(f.rpcCalls.slice(before)).toHaveLength(0);
  });

  it("surfaces a failed edit instead of reporting success", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await approvedCashPurchase(f);
    f.failRpc("update_purchase_with_effects", "Purchase not found");

    await expect(
      updatePurchase(
        db(f),
        purchase.id,
        {
          isPaid: false,
          items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
        },
        OWNER,
      ),
    ).rejects.toThrow(/Purchase not found/);
  });
});
