/**
 * When a corrected arrival time contradicts an answer the owner saved.
 *
 * Saving the answer is what the owner asked for: a delivery dated on a count's
 * own day could not be ordered from the dates, so he was asked the same
 * unanswerable question on every re-run. The answer now persists and outranks
 * the recorded times, because it is a judgement about two specific events.
 *
 * That precedence has one sharp edge. Record a real arrival time afterwards —
 * from a delivery note, a supplier's dispatch record — and the saved judgement
 * goes on winning, silently, with a fact beside it saying otherwise. So the
 * correction is allowed, never silent, and the owner can keep the answer, clear
 * it so the times decide, or replace it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { submitCount, reviewCount, reconcileCount } from "./inventory-count";
import { recordWorkerPurchase, updatePurchase } from "./purchases";
import { CountImpactError } from "./count-impact";
import { listSavedReceiptOrder } from "@/repositories/count-receipt-order";
import { listUsageBySource } from "@/repositories/inventory-usage";
import { getInventoryItem } from "@/repositories/inventory-items";
import { bahrainInstant } from "@/lib/dates";

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

const COUNT_DAY = "2026-12-04";
const LATER = "2026-12-08";

function milk() {
  return {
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
    stock_base_qty: 5_000,
    stock_value_fils: 2_500,
    last_unit_cost_fils: 500,
    default_cost_fils: 500,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
  };
}

function seed() {
  const items = [milk()];
  return makeFakeDb({
    inventory_items: items,
    inventory_items_worker: items.map((i) => ({ ...i })),
    inventory_cost_history: [],
    inventory_usage: [],
    inventory_counts: [],
    inventory_count_items: [],
    count_receipt_order: [],
    purchases: [],
    purchase_items: [],
    waste_logs: [],
    cash_movements: [],
    profiles: [{ id: WORKER, display_name: "Sara" }],
  });
}

/**
 * A delivery and a count on the same day, the owner answering "it arrived
 * after I counted" and approving. The saved answer is what everything below
 * then argues with.
 */
async function savedAnswer(opts: { purchaseTime?: string; countTime?: string } = {}) {
  const f = seed();
  const { purchase } = await recordWorkerPurchase(
    db(f),
    {
      purchasedOn: COUNT_DAY,
      isPaid: false,
      mode: "supplier_delivery",
      items: [{ inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 }],
      ...(opts.purchaseTime ? { effectiveAt: opts.purchaseTime } : {}),
    },
    WORKER,
  );

  const count = await submitCount(
    db(f),
    {
      effectiveOn: COUNT_DAY,
      ...(opts.countTime ? { effectiveAt: opts.countTime } : {}),
      items: [{ inventoryItemId: "item-milk", countedStockQty: 5 }],
    },
    WORKER,
  );

  await reviewCount(db(f), count.id, "approve", OWNER, {
    receivedAfterCount: [purchase.id],
  });

  const saved = [...(await listSavedReceiptOrder(db(f), count.id)).values()];
  expect(saved).toHaveLength(1);
  expect(saved[0].arrivedAfter).toBe(true);

  return { f, purchaseId: purchase.id, countId: count.id };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${LATER}T09:00:00Z`));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("detecting the contradiction", () => {
  it("refuses a time correction that the saved answer contradicts", async () => {
    const { f, purchaseId, countId } = await savedAnswer({
      countTime: bahrainInstant(COUNT_DAY, "22:00")!,
    });

    // The delivery note turns up: it arrived at 08:15, long before the 22:00
    // count. The owner answered "after", which is now demonstrably wrong.
    const arrived = bahrainInstant(COUNT_DAY, "08:15")!;
    let caught: CountImpactError | null = null;
    try {
      await updatePurchase(
        db(f),
        purchaseId,
        {
          purchasedOn: COUNT_DAY,
          effectiveAt: arrived,
          isPaid: false,
          items: [
            { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
          ],
        },
        OWNER,
      );
    } catch (e) {
      caught = e as CountImpactError;
    }

    expect(caught).toBeInstanceOf(CountImpactError);
    const conflicts = caught!.impact.orderConflicts;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      countId,
      countEffectiveOn: COUNT_DAY,
      savedArrivedAfter: true,
      derivedArrivedAfter: false,
      noLongerSameDay: false,
    });
  });

  it("refuses when the delivery moves off the count's day", async () => {
    // The answer settles an ordering question that stops existing once the
    // dates differ, and the count's expected position changes with it.
    const { f, purchaseId } = await savedAnswer();
    let caught: CountImpactError | null = null;
    try {
      await updatePurchase(
        db(f),
        purchaseId,
        {
          purchasedOn: "2026-12-05",
          isPaid: false,
          items: [
            { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
          ],
        },
        OWNER,
      );
    } catch (e) {
      caught = e as CountImpactError;
    }
    expect(caught!.impact.orderConflicts[0]).toMatchObject({
      noLongerSameDay: true,
      savedArrivedAfter: true,
    });
  });

  it("says nothing when the recorded times AGREE with the saved answer", async () => {
    // A correction that confirms the judgement is not a conflict, and warning
    // about it would train the owner to click through warnings.
    const { f, purchaseId } = await savedAnswer({
      countTime: bahrainInstant(COUNT_DAY, "08:00")!,
    });
    await expect(
      updatePurchase(
        db(f),
        purchaseId,
        {
          purchasedOn: COUNT_DAY,
          effectiveAt: bahrainInstant(COUNT_DAY, "20:30")!,
          isPaid: false,
          items: [
            { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
          ],
        },
        OWNER,
      ),
    ).resolves.toBeUndefined();
  });

  it("says nothing when only one side carries a time", async () => {
    /*
     * The saved answer is still the only evidence there is. This is the
     * historical case and the common one — the whole reason the answer is
     * saved — so it must not raise a warning on every price correction.
     */
    const { f, purchaseId } = await savedAnswer();
    await expect(
      updatePurchase(
        db(f),
        purchaseId,
        {
          purchasedOn: COUNT_DAY,
          effectiveAt: bahrainInstant(COUNT_DAY, "08:15")!,
          isPaid: false,
          items: [
            { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
          ],
        },
        OWNER,
      ),
    ).resolves.toBeUndefined();
  });

  it("goes ahead once the owner confirms, and nothing is written before that", async () => {
    const { f, purchaseId } = await savedAnswer({
      countTime: bahrainInstant(COUNT_DAY, "22:00")!,
    });
    const before = f.tables.purchases[0].effective_at ?? null;
    const arrived = bahrainInstant(COUNT_DAY, "08:15")!;

    await expect(
      updatePurchase(
        db(f),
        purchaseId,
        {
          purchasedOn: COUNT_DAY,
          effectiveAt: arrived,
          isPaid: false,
          items: [
            { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
          ],
        },
        OWNER,
      ),
    ).rejects.toThrow();
    expect(f.tables.purchases[0].effective_at ?? null).toBe(before);

    await updatePurchase(
      db(f),
      purchaseId,
      {
        purchasedOn: COUNT_DAY,
        effectiveAt: arrived,
        isPaid: false,
        items: [
          { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
        ],
      },
      OWNER,
      { confirmCountImpact: true },
    );
    const call = f.rpcCalls.filter(
      (c) => c.fn === "update_purchase_with_effects",
    );
    expect(call).toHaveLength(1);
    expect(call[0].args.p_effective_at).toBe(arrived);
  });
});

describe("clearing a saved answer so the times decide", () => {
  it("forgets the pair and re-measures from the recorded times", async () => {
    /*
     * End to end: the owner answered "after", a delivery note later proves it
     * arrived first, and clearing the answer makes the count read the fact.
     *
     * The shelf held 5 L and the worker counted 5. Answered "after", the
     * delivery is unwound out of the expected position, so expected is 5 and
     * the count agrees — nothing booked. With the times in force the goods
     * WERE on the shelf, so expected is 17 L and the count is 12 L short.
     */
    const { f, purchaseId, countId } = await savedAnswer({
      countTime: bahrainInstant(COUNT_DAY, "22:00")!,
    });
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);

    await updatePurchase(
      db(f),
      purchaseId,
      {
        purchasedOn: COUNT_DAY,
        effectiveAt: bahrainInstant(COUNT_DAY, "08:15")!,
        isPaid: false,
        items: [
          { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
        ],
      },
      OWNER,
      { confirmCountImpact: true },
    );

    await reconcileCount(db(f), countId, OWNER, {
      forgetSavedOrderFor: [purchaseId],
    });

    // The judgement is gone, not replaced by its opposite.
    expect((await listSavedReceiptOrder(db(f), countId)).size).toBe(0);

    const usage = await listUsageBySource(db(f), "count", countId);
    expect(usage).toHaveLength(1);
    expect(usage[0].qtyBase).toBe(12_000);
    expect(usage[0].usageClass).toBe("shrinkage");
  });

  it("leaves a saved answer alone on an ordinary re-run", async () => {
    // The property the owner asked for in as many words: both re-run buttons
    // must produce identical results, saved answers included.
    const { f, purchaseId, countId } = await savedAnswer({
      countTime: bahrainInstant(COUNT_DAY, "22:00")!,
      purchaseTime: bahrainInstant(COUNT_DAY, "08:15")!,
    });

    await reconcileCount(db(f), countId, OWNER);

    const saved = [...(await listSavedReceiptOrder(db(f), countId)).values()];
    expect(saved).toHaveLength(1);
    expect(saved[0].arrivedAfter).toBe(true);
    // And the figures still follow the ANSWER, not the times.
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);
    expect((await getInventoryItem(db(f), "item-milk"))!.stockBaseQty).toBe(5_000);
    expect(saved[0].purchaseId).toBe(purchaseId);
  });

  it("replaces an answer when the owner gives a different one", async () => {
    const { f, purchaseId, countId } = await savedAnswer();
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);

    // "Actually, it was already here." Sent as an empty flag list with the
    // save enabled, which is what the review page does when every toggle is off.
    await reconcileCount(db(f), countId, OWNER, { receivedAfterCount: [] });

    const saved = [...(await listSavedReceiptOrder(db(f), countId)).values()];
    expect(saved).toHaveLength(1);
    expect(saved[0].purchaseId).toBe(purchaseId);
    expect(saved[0].arrivedAfter).toBe(false);

    /*
     * And the FIGURES follow it, which is the half that nearly shipped broken.
     * A present answer is complete over the same-day set, so leaving an id out
     * of it says "that one was already here" rather than saying nothing: the
     * 12 L the delivery brought is back in the expected position and the count
     * is short by it. Were the answer read as silence, the saved "after" would
     * still have planned the figures while the opposite was written beside
     * them, and the next re-run would have moved the money on its own.
     */
    const usage = await listUsageBySource(db(f), "count", countId);
    expect(usage).toHaveLength(1);
    expect(usage[0].qtyBase).toBe(12_000);
    expect(usage[0].usageClass).toBe("shrinkage");
  });

  it("keeps a saved answer for a delivery the owner did not ask about", async () => {
    /*
     * The completeness above is bounded by the SAME-DAY set: a present answer
     * settles the deliveries the panel could have shown and nothing else. A
     * saved answer for a delivery dated some other day is not contradicted by
     * a list that never mentioned it, because that delivery's ordering
     * question does not arise on this count at all.
     */
    const { f, countId } = await savedAnswer();

    const { purchase: elsewhere } = await recordWorkerPurchase(
      db(f),
      {
        purchasedOn: LATER,
        isPaid: false,
        mode: "supplier_delivery",
        items: [
          { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 6_000 },
        ],
      },
      WORKER,
    );
    // Seeded straight into the table: there is no repository writer, because
    // the only legitimate writes happen inside the approval transaction.
    await db(f)
      .from("count_receipt_order")
      .insert([
        {
          count_id: countId,
          purchase_id: elsewhere.id,
          arrived_after: true,
          decided_by: OWNER,
          decided_at: `${LATER}T09:00:00Z`,
        },
      ]);

    await reconcileCount(db(f), countId, OWNER, { receivedAfterCount: [] });

    const saved = await listSavedReceiptOrder(db(f), countId);
    expect(saved.get(elsewhere.id)?.arrivedAfter).toBe(true);
  });
});
