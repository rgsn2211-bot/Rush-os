/**
 * The moment a delivery arrived, captured on every path that records one.
 *
 * This is what stops the owner being asked, weeks later, whether the goods
 * were on the shelf he counted. The December 2026 case is the worked example:
 * two dairy deliveries dated the same day as a count, 26,545 fils riding on
 * the answer, and nothing in the database able to settle it.
 *
 * Two properties matter as much as the capture itself:
 *   - a path that records no moment stores NULL, never a convenient "now";
 *   - an edit to an unrelated field leaves a recorded moment, or a historical
 *     unknown, exactly as it was.
 */

import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  recordPurchase,
  recordWorkerPurchase,
  receivePurchaseByOwner,
  receivePurchaseByWorker,
  orderPurchase,
  updatePurchase,
  approvePurchase,
} from "./purchases";
import { bahrainInstant } from "@/lib/dates";

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

const DAY = "2026-12-04";
const ARRIVED = bahrainInstant(DAY, "08:15")!;

function item() {
  return {
    id: "item-1",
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
    stock_base_qty: 0,
    stock_value_fils: 0,
    last_unit_cost_fils: 0,
    default_cost_fils: 0,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
  };
}

const fresh = () =>
  makeFakeDb({
    inventory_items: [item()],
    // Worker paths read the cost-free view, which is a separate relation.
    inventory_items_worker: [item()],
    purchases: [],
    purchase_items: [],
  });

const line = { inventoryItemId: "item-1", purchaseQty: 1, unitCostFils: 2000 };

describe("capturing the arrival moment", () => {
  it("records it on a worker's delivery", async () => {
    const f = fresh();
    const { purchase } = await recordWorkerPurchase(
      db(f),
      {
        mode: "supplier_delivery",
        purchasedOn: DAY,
        effectiveAt: ARRIVED,
        isPaid: false,
        items: [line],
      },
      WORKER,
    );
    expect(f.tables.purchases[0].effective_at).toBe(ARRIVED);
    // And nothing else about the record moved: the business date still decides
    // the period, as it always did.
    expect(purchase.purchasedOn).toBe(DAY);
  });

  it("records it on an owner's one-shot purchase", async () => {
    const f = fresh();
    await recordPurchase(
      db(f),
      { purchasedOn: DAY, effectiveAt: ARRIVED, isPaid: false, items: [line] },
      OWNER,
    );
    expect(f.tables.purchases[0].effective_at).toBe(ARRIVED);
  });

  it("records it when the OWNER receives an open order", async () => {
    /*
     * This path is the one the code used to call out as missing. It dated
     * stock to `today()` on the reasoning that the owner is at the door as
     * they type — right for a receipt entered then, wrong for one entered
     * days later, which is exactly when a count has already been taken.
     */
    const f = fresh();
    const { purchase, items } = await orderPurchase(
      db(f),
      { purchasedOn: "2026-11-28", items: [line] },
      OWNER,
    );
    await receivePurchaseByOwner(
      db(f),
      purchase.id,
      {
        receivedOn: DAY,
        effectiveAt: ARRIVED,
        items: [{ purchaseItemId: items[0].id, purchaseQty: 1, unitCostFils: 2000 }],
      },
      OWNER,
    );
    const row = f.tables.purchases[0];
    expect(row.effective_at).toBe(ARRIVED);
    // The stock is dated to the ARRIVAL, not to the day the order was placed
    // and not to today.
    expect(row.received_on).toBe(DAY);
  });

  it("records it when the WORKER receives an open order", async () => {
    const f = fresh();
    const { purchase, items } = await orderPurchase(
      db(f),
      { purchasedOn: "2026-11-28", items: [line] },
      OWNER,
    );
    /*
     * The worker path reads `purchase_items_worker`, a cost-free view. The
     * fake database has tables and no views, so the row is mirrored across by
     * hand — the same thing the other worker-path tests do.
     */
    f.tables.purchase_items_worker = f.tables.purchase_items.map((r) => ({
      ...r,
    }));

    await receivePurchaseByWorker(
      db(f),
      purchase.id,
      {
        receivedOn: DAY,
        effectiveAt: ARRIVED,
        items: [{ purchaseItemId: items[0].id, purchaseQty: 1 }],
      },
      WORKER,
    );
    const row = f.tables.purchases[0];
    expect(row.status).toBe("needs_review");
    // No stock, no cost — the owner still prices it — but the goods are on the
    // shelf from this moment, which is what a count taken tonight will find.
    expect(row.effective_at).toBe(ARRIVED);
  });

  it("stores NULL where no moment was recorded", async () => {
    const f = fresh();
    await recordWorkerPurchase(
      db(f),
      { mode: "supplier_delivery", purchasedOn: DAY, isPaid: false, items: [line] },
      WORKER,
    );
    expect(f.tables.purchases[0].effective_at ?? null).toBeNull();
  });

  it("refuses a moment that falls on a different day from the delivery", async () => {
    const f = fresh();
    await expect(
      recordWorkerPurchase(
        db(f),
        {
          mode: "supplier_delivery",
          purchasedOn: DAY,
          effectiveAt: bahrainInstant("2026-12-06", "08:15")!,
          isPaid: false,
          items: [line],
        },
        WORKER,
      ),
    ).rejects.toThrow(/2026-12-06/);
    // Refused before anything was written.
    expect(f.tables.purchases).toHaveLength(0);
  });
});

describe("preserving a moment nobody recorded", () => {
  async function pending(f: FakeDb, effectiveAt?: string) {
    const { purchase } = await recordWorkerPurchase(
      db(f),
      {
        mode: "supplier_delivery",
        purchasedOn: DAY,
        isPaid: false,
        items: [line],
        ...(effectiveAt ? { effectiveAt } : {}),
      },
      WORKER,
    );
    return purchase.id;
  }

  it("leaves an unknown moment unknown when an unrelated field is edited", async () => {
    /*
     * The property the owner asked for in as many words. A historical
     * delivery has no recorded time and never will; correcting its supplier or
     * its price must not hand it the moment that correction was made, which
     * would be a fabricated fact in a financial record.
     */
    const f = fresh();
    const id = await pending(f);
    await updatePurchase(
      db(f),
      id,
      { purchasedOn: DAY, isPaid: false, items: [{ ...line, unitCostFils: 2500 }] },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "update_purchase_with_effects")!;
    expect(call.args.p_set_effective_at).toBe(false);
  });

  it("leaves a RECORDED moment alone for the same reason", async () => {
    const f = fresh();
    const id = await pending(f, ARRIVED);
    await updatePurchase(
      db(f),
      id,
      { purchasedOn: DAY, isPaid: false, items: [{ ...line, unitCostFils: 2500 }] },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "update_purchase_with_effects")!;
    expect(call.args.p_set_effective_at).toBe(false);
  });

  it("writes a corrected moment when the edit carries one", async () => {
    const f = fresh();
    const id = await pending(f);
    const corrected = bahrainInstant(DAY, "19:45")!;
    await updatePurchase(
      db(f),
      id,
      { purchasedOn: DAY, effectiveAt: corrected, isPaid: false, items: [line] },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "update_purchase_with_effects")!;
    expect(call.args.p_set_effective_at).toBe(true);
    expect(call.args.p_effective_at).toBe(corrected);
  });

  it("erases a wrong moment on an explicit null", async () => {
    const f = fresh();
    const id = await pending(f, ARRIVED);
    await updatePurchase(
      db(f),
      id,
      { purchasedOn: DAY, effectiveAt: null, isPaid: false, items: [line] },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "update_purchase_with_effects")!;
    expect(call.args.p_set_effective_at).toBe(true);
    expect(call.args.p_effective_at).toBeNull();
  });

  it("refuses a corrected moment that contradicts the delivery's date", async () => {
    const f = fresh();
    const id = await pending(f);
    await expect(
      updatePurchase(
        db(f),
        id,
        {
          purchasedOn: DAY,
          effectiveAt: bahrainInstant("2026-12-01", "10:00")!,
          isPaid: false,
          items: [line],
        },
        OWNER,
      ),
    ).rejects.toThrow(/2026-12-01/);
  });

  it("does not stamp a moment when the owner APPROVES a receipt", async () => {
    /*
     * Approval is when the owner got round to it, which is not evidence about
     * when anything physically happened. Stamping here would overwrite a time
     * the worker recorded with one that means nothing.
     */
    const f = fresh();
    const id = await pending(f, ARRIVED);
    await approvePurchase(
      db(f),
      id,
      {
        items: [
          {
            purchaseItemId: f.tables.purchase_items[0].id as string,
            unitCostFils: 2000,
          },
        ],
      },
      OWNER,
    );
    expect(f.tables.purchases[0].effective_at).toBe(ARRIVED);
  });
});
