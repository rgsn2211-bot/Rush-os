import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  recordPurchase,
  updatePurchase,
  cancelPurchase,
  approvePurchase,
  orderPurchase,
  receivePurchaseByOwner,
} from "./purchases";
import { getPayables } from "./money";
import { getRegisterBalance, getBankBalance } from "@/repositories/cash-movements";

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

describe("reversing a purchase does not invent inventory", () => {
  /**
   * Both reversal sites clamped with `Math.max(0, …)`. The clamp only shows
   * itself once the goods have moved on, which is the normal case by the time
   * anyone notices a purchase was wrong.
   */
  it("restores an untouched purchase exactly", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
      OWNER,
      "approved",
    );
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(24000);
    expect(f.tables.inventory_items[0].stock_value_fils).toBe(1000);

    await cancelPurchase(db(f), purchase.id);

    expect(f.tables.inventory_items[0].stock_base_qty).toBe(0);
    expect(f.tables.inventory_items[0].stock_value_fils).toBe(0);
  });

  it("takes stock negative when the goods have already been sold", async () => {
    // Received 2 cases for 1.000 BHD and sold the lot: 0 on hand, 0 value.
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
      OWNER,
      "approved",
    );
    f.tables.inventory_items[0].stock_base_qty = 0;
    f.tables.inventory_items[0].stock_value_fils = 0;

    await cancelPurchase(db(f), purchase.id);

    // The clamp left 0 / 0 here, so 1.000 BHD of cost vanished from the books
    // and the item's average was wrong from then on. The truth is that the
    // shop is 24 000 ml short and owes that value back.
    const item = f.tables.inventory_items[0];
    expect(item.stock_base_qty).toBe(-24000);
    expect(item.stock_value_fils).toBe(-1000);
    // The invariant the rest of the costing module keeps into negative
    // territory: value = average x quantity, so a later receipt self-corrects.
    expect(item.stock_value_fils / item.stock_base_qty).toBeCloseTo(1000 / 24000, 10);
  });

  it("a later receipt brings a negative position back to a clean average", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
      OWNER,
      "approved",
    );
    f.tables.inventory_items[0].stock_base_qty = 0;
    f.tables.inventory_items[0].stock_value_fils = 0;
    await cancelPurchase(db(f), purchase.id); // -24 000 / -1000

    // Buy 3 cases at the same rate: 36 000 ml for 1.500 BHD.
    await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 3, unitCostFils: 500 }] },
      OWNER,
      "approved",
    );

    const item = f.tables.inventory_items[0];
    expect(item.stock_base_qty).toBe(12000);
    expect(item.stock_value_fils).toBe(500);
    // Still 1000 fils per 24 000 ml — the same rate it always was. Under the
    // clamp this would have read 1500 / 36 000 after the lost 1000.
    expect(item.stock_value_fils / item.stock_base_qty).toBeCloseTo(1000 / 24000, 10);
  });

  it("asks for an edit that re-lands from a negative position", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
      OWNER,
      "approved",
    );
    // All of it sold, then the owner notices the cost was wrong.
    f.tables.inventory_items[0].stock_base_qty = 0;
    f.tables.inventory_items[0].stock_value_fils = 0;
    const before = f.rpcCalls.length;

    await updatePurchase(
      db(f),
      purchase.id,
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 600 }] },
      OWNER,
    );

    // The service sends the corrected line and nothing else; the function
    // reverses −24 000 / −1000 and re-lands +24 000 / +1200 under its own row
    // lock, so the item ends at 0 / +200 — exactly the under-recorded cost.
    // That outcome is asserted in `supabase/tests/purchase_edit.sql`, where the
    // arithmetic actually runs; the clamp it replaces would have left 0 / 0.
    expect(f.rpcCalls.slice(before)[0].args).toMatchObject({
      p_total_fils: 1200,
      p_lines: [
        {
          inventory_item_id: "item-1",
          base_qty: 24000,
          line_total_fils: 1200,
        },
      ],
    });
    // And the service did not touch stock itself on the way.
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(0);
    expect(f.tables.inventory_items[0].stock_value_fils).toBe(0);
  });
});

describe("a purchase marked paid always debits an account", () => {
  /**
   * The lost payable. `is_paid = true` with no movement is unrecoverable: the
   * purchase claims it is settled, the account was never debited, and
   * `getPayables` lists only unpaid purchases so it never appears again.
   */
  it("posts the bank payment on a purchase still awaiting review", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
      OWNER,
      "needs_review",
    );
    expect(await getPayables(db(f))).toHaveLength(1);

    // "I paid this one by bank transfer when it arrived."
    await updatePurchase(
      db(f),
      purchase.id,
      {
        isPaid: true,
        paidMethod: "bank",
        paidOn: "2026-07-09",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
      },
      OWNER,
    );

    /*
     * The edit asks for is_paid with a method, a date and a non-zero total, so
     * `update_purchase_with_effects` has everything it needs to post the bank
     * debit — and it refuses the call outright if any of the three is missing.
     * That the debit lands, and that the purchase leaves the payables list only
     * because it did, is asserted in `supabase/tests/purchase_edit.sql`.
     *
     * Before this, `updatePurchase` gated the movement on the purchase's
     * STATUS, so a needs_review purchase marked paid by bank set is_paid = true
     * and posted nothing: permanently paid, never debited, and gone from
     * getPayables for good, since that lists only unpaid purchases.
     */
    expect(f.rpcCalls.at(-1)).toMatchObject({
      fn: "update_purchase_with_effects",
      args: {
        p_is_paid: true,
        p_paid_method: "bank",
        p_paid_on: "2026-07-09",
        p_total_fils: 1000,
      },
    });
  });

  it("posts the payment when the purchase is created paid but unreviewed", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    await recordPurchase(
      db(f),
      {
        isPaid: true,
        paidMethod: "bank",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
        purchasedOn: "2026-07-09",
      },
      OWNER,
      "needs_review",
    );

    expect(await getBankBalance(db(f))).toBe(-1000);
    expect(await getPayables(db(f))).toHaveLength(0);
    // Stock still waits for approval — only the money moved.
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(0);
  });

  it("dates the payment when the money moved, not when the goods arrived", async () => {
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

    // One value for the header and the movement, so the two cannot disagree
    // about when the money left. The movement itself is posted inside the
    // transaction; `supabase/tests/purchase_edit.sql` checks it carries this
    // date and not the delivery date.
    expect(f.rpcCalls.at(-1)!.args).toMatchObject({
      p_purchased_on: "2026-08-16",
      p_paid_on: "2026-11-09",
    });
  });

  it("refuses to mark it paid without saying how", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      { isPaid: false, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
      OWNER,
      "approved",
    );

    await expect(
      updatePurchase(
        db(f),
        purchase.id,
        { isPaid: true, items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }] },
        OWNER,
      ),
    ).rejects.toThrow(/cash or bank transfer/i);
    // Still a payable, and still has its stock.
    expect(await getPayables(db(f))).toHaveLength(1);
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(24000);
  });

  it("refuses to mark a purchase paid while it totals nothing", async () => {
    // The worker records a delivery with no costs; the owner must not be able
    // to tick "paid" before entering them.
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await recordPurchase(
      db(f),
      {
        isPaid: false,
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 0, freeOfCharge: true }],
      },
      OWNER,
      "needs_review",
    );

    await expect(
      updatePurchase(
        db(f),
        purchase.id,
        {
          isPaid: true,
          paidMethod: "bank",
          items: [
            { inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 0, freeOfCharge: true },
          ],
        },
        OWNER,
      ),
    ).rejects.toThrow(/cannot be paid for 0\.000/i);
    expect(await getPayables(db(f))).toHaveLength(1);
    expect(f.tables.cash_movements ?? []).toHaveLength(0);
  });

  it("still reconciles a worker cash purchase to the approved cost", async () => {
    // The existing behaviour this must not disturb: the register moved at
    // submit, so approving at a corrected cost re-posts the difference.
    const f = makeFakeDb({
      inventory_items: [baseItem()],
      cash_movements: [
        {
          id: "seed",
          direction: "in",
          reason: "Opening cash",
          amount_fils: 50000,
          method: "Cash",
          occurred_on: "2026-07-01",
          affects_pl: false,
          account: "register",
          source_type: null,
          source_id: null,
        },
      ],
    });
    const { purchase, items } = await recordPurchase(
      db(f),
      {
        isPaid: true,
        paidMethod: "cash",
        items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 500 }],
      },
      OWNER,
      "needs_review",
    );
    expect(await getRegisterBalance(db(f))).toBe(49000);

    await approvePurchase(
      db(f),
      purchase.id,
      { items: [{ purchaseItemId: items[0].id, unitCostFils: 600 }] },
      OWNER,
    );

    // 1.200 BHD out of the till, not 1.000 and not both.
    expect(await getRegisterBalance(db(f))).toBe(48800);
    expect(
      f.tables.cash_movements.filter((m) => m.source_type === "purchase_payment"),
    ).toHaveLength(1);
  });
});

describe("receiving an order will not land stock worth nothing", () => {
  /**
   * The owner receive path auto-approves and lands the stock, so it is a
   * valuation moment like approval — but its cost field is optional (omitted
   * keeps the order's draft), so only the service can see the resolved figure.
   */
  const order = (f: FakeDb) =>
    orderPurchase(
      db(f),
      { items: [{ inventoryItemId: "item-1", purchaseQty: 2, unitCostFils: 0 }] },
      OWNER,
    );

  it("refuses a receipt that resolves to no cost, and names the item", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase, items } = await order(f);

    await expect(
      receivePurchaseByOwner(
        db(f),
        purchase.id,
        { items: [{ purchaseItemId: items[0].id, purchaseQty: 2 }] },
        OWNER,
      ),
    ).rejects.toThrow(/Milk: Enter the cost/);

    // Nothing landed.
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(0);
    expect(f.tables.purchases[0].status).toBe("ordered");
  });

  it("accepts a receipt stated to be free", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase, items } = await order(f);

    await receivePurchaseByOwner(
      db(f),
      purchase.id,
      {
        items: [
          { purchaseItemId: items[0].id, purchaseQty: 2, freeOfCharge: true },
        ],
      },
      OWNER,
    );

    // The stock is real even though it cost nothing, so it is on the books at
    // zero value — which is the truth, not an accident.
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(24000);
    expect(f.tables.inventory_items[0].stock_value_fils).toBe(0);
    expect(f.tables.purchases[0].status).toBe("approved");
  });

  it("accepts an ordinary receipt with the cost entered", async () => {
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase, items } = await order(f);

    await receivePurchaseByOwner(
      db(f),
      purchase.id,
      {
        items: [
          { purchaseItemId: items[0].id, purchaseQty: 2, unitCostFils: 500 },
        ],
      },
      OWNER,
    );

    expect(f.tables.inventory_items[0].stock_base_qty).toBe(24000);
    expect(f.tables.inventory_items[0].stock_value_fils).toBe(1000);
  });

  it("leaves a drafted order alone — an expected price may be unknown", async () => {
    // Only RECEIVING is refused. Ordering at no expected cost touches nothing.
    const f = makeFakeDb({ inventory_items: [baseItem()] });
    const { purchase } = await order(f);
    expect(purchase.status).toBe("ordered");
    expect(purchase.totalFils).toBe(0);
    expect(f.tables.inventory_items[0].stock_base_qty).toBe(0);
  });
});
