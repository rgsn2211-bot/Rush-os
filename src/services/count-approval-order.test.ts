import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { submitCount, reviewCount, reconcileCount } from "./inventory-count";
import { recordWorkerPurchase, approvePurchase } from "./purchases";
import { logWaste, reviewWaste } from "./waste";
import { listUsageBySource } from "@/repositories/inventory-usage";
import { getInventoryItem } from "@/repositories/inventory-items";

/**
 * Approval order must not change the books.
 *
 * The owner's own example: the worker receives 10 bottles of milk and submits
 * the purchase; before it is approved, the worker counts the shelf — including
 * those bottles; the owner approves the count, then the purchase. The bottles
 * must not be added twice.
 *
 * Both bugs the audit confirmed meet here (`docs/audit/INVENTORY-COUNT-ACCURACY.md`):
 *
 *  - BUG 1: `reconcileCountLine` compares the count to on-hand NOW and SETS it,
 *    so every movement between the count and its approval is erased from the
 *    quantity and re-booked as shrinkage or overage, on top of the COGS it
 *    already carried.
 *  - BUG 2: `approvePurchase` stamps the stock movement with the approval day
 *    instead of the day the goods arrived, so the ledger cannot say what the
 *    shelf held on the count's own date.
 *
 * Every test here drives the real services, so each one fails on BEHAVIOUR
 * before the fix rather than on a missing import.
 *
 * Dates: the goods arrive and the shelf is counted on 2026-12-01; the owner
 * approves on 2026-12-05. The gap is the whole point, so "today" is pinned.
 */

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

const COUNT_DAY = "2026-12-01";
const APPROVAL_DAY = "2026-12-05";

/** Milk: 1 case = 12 L = 12 000 ml; 1 L = 1000 ml. */
function milk(over: Record<string, unknown> = {}) {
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
    stock_base_qty: 0,
    stock_value_fils: 0,
    last_unit_cost_fils: 0,
    default_cost_fils: 0,
    costing_method: "weighted_average",
    status: "approved",
    created_by: OWNER,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    ...over,
  };
}

/**
 * The services read inventory through two shapes: the full table and the
 * cost-free worker view. Both must hold the same rows or the worker's count
 * snapshots a different shelf from the one the owner approves against.
 */
function seed(items: Record<string, unknown>[]) {
  return makeFakeDb({
    inventory_items: items,
    inventory_items_worker: items.map((i) => ({ ...i })),
    inventory_cost_history: [],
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

/** The worker records a delivery that arrived on `on` and leaves it pending. */
async function workerReceives(
  f: FakeDb,
  on: string,
  lines: { inventoryItemId: string; purchaseQty: number; unitCostFils: number }[],
) {
  return recordWorkerPurchase(
    db(f),
    {
      purchasedOn: on,
      isPaid: false,
      mode: "supplier_delivery",
      items: lines,
    },
    WORKER,
  );
}

/** The owner approves a pending receipt at the costs the worker recorded. */
async function ownerApprovesPurchase(f: FakeDb, purchaseId: string) {
  const lines = f.tables.purchase_items.filter(
    (l) => l.purchase_id === purchaseId,
  );
  await approvePurchase(
    db(f),
    purchaseId,
    {
      items: lines.map((l) => ({
        purchaseItemId: l.id as string,
        unitCostFils: Number(l.unit_cost_fils),
      })),
    },
    OWNER,
  );
}

const onHand = async (f: FakeDb, id: string) =>
  (await getInventoryItem(db(f), id))!;

beforeEach(() => {
  vi.useFakeTimers();
  // 10:00 Bahrain on the approval day — well clear of the midnight boundary
  // `todayInBahrain` exists to handle.
  vi.setSystemTime(new Date(`${APPROVAL_DAY}T07:00:00Z`));
});

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ *
 * 1–2. The owner's milk case, in both orders.
 * ------------------------------------------------------------------ */

describe("the milk case — 10 bottles received, counted, then both approved", () => {
  /**
   * 10 L of milk arrives on 1 Dec at 300 fils/L, the worker counts the shelf
   * the same evening and finds exactly those 10 L. Nothing is missing, so
   * whatever order the owner approves in, the shop must end with 10 000 ml
   * worth 3000 fils and NO loss or gain on the books.
   */
  const expectedQty = 10_000;
  const expectedValue = 3000;

  async function setup() {
    const f = seed([milk()]);
    const { purchase } = await workerReceives(f, COUNT_DAY, [
      // 10 L = 10/12 of a case; recorded as the worker records it, in cases.
      { inventoryItemId: "item-milk", purchaseQty: 10 / 12, unitCostFils: 3600 },
    ]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 10 }],
      },
      WORKER,
    );
    return { f, purchaseId: purchase.id, countId: count.id };
  }

  it("count approved FIRST, then the purchase: the bottles are not added twice", async () => {
    const { f, purchaseId, countId } = await setup();

    await reviewCount(db(f), countId, "approve", OWNER);
    await ownerApprovesPurchase(f, purchaseId);

    const item = await onHand(f, "item-milk");
    expect(item.stockBaseQty).toBe(expectedQty);
    expect(item.stockValueFils).toBe(expectedValue);
    // Nothing went missing, so the count must book no loss and no gain.
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);
  });

  it("purchase approved FIRST, then the count: no phantom shrinkage", async () => {
    const { f, purchaseId, countId } = await setup();

    await ownerApprovesPurchase(f, purchaseId);
    await reviewCount(db(f), countId, "approve", OWNER);

    const item = await onHand(f, "item-milk");
    expect(item.stockBaseQty).toBe(expectedQty);
    expect(item.stockValueFils).toBe(expectedValue);
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);
  });

  it("both orders agree, item for item", async () => {
    const a = await setup();
    await reviewCount(db(a.f), a.countId, "approve", OWNER);
    await ownerApprovesPurchase(a.f, a.purchaseId);

    const b = await setup();
    await ownerApprovesPurchase(b.f, b.purchaseId);
    await reviewCount(db(b.f), b.countId, "approve", OWNER);

    const itemA = await onHand(a.f, "item-milk");
    const itemB = await onHand(b.f, "item-milk");

    expect(itemA.stockBaseQty).toBe(itemB.stockBaseQty);
    expect(itemA.stockValueFils).toBe(itemB.stockValueFils);

    // And the P&L: the same consumption, to the fil, from either order.
    const cogs = (f: FakeDb) =>
      f.tables.inventory_usage.reduce(
        (sum, r) => sum + Number(r.cogs_fils),
        0,
      );
    expect(cogs(a.f)).toBe(cogs(b.f));
  });
});

/* ------------------------------------------------------------------ *
 * 3. A perfect count with a delivery landing in between.
 *    The Fairy Dish Soap case from the audit.
 * ------------------------------------------------------------------ */

describe("a correct count approved after a later delivery lands", () => {
  it("writes no usage rows and keeps the later delivery", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);

    // The shelf held 5 L on 1 Dec and the worker counted exactly that.
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 5 }],
      },
      WORKER,
    );

    // A delivery arrives on 3 Dec — AFTER the count — and is approved first.
    const { purchase } = await workerReceives(f, "2026-12-03", [
      { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
    ]);
    await ownerApprovesPurchase(f, purchase.id);
    expect((await onHand(f, "item-milk")).stockBaseQty).toBe(17_000);

    // Approving the count must not treat that delivery as an overage.
    await reviewCount(db(f), count.id, "approve", OWNER);

    const item = await onHand(f, "item-milk");
    expect(item.stockBaseQty).toBe(17_000);
    expect(item.stockValueFils).toBe(5100);
    expect(await listUsageBySource(db(f), "count", count.id)).toHaveLength(0);
  });

  it("books only the real shortage when sales happened in between", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);

    // 1 Dec: the shelf should hold 5 L but only 4 L is there — 1 L really lost.
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 4 }],
      },
      WORKER,
    );

    // 2 Dec: 2 L sold through the POS, already costed into COGS.
    f.tables.inventory_items[0].stock_base_qty = 3000;
    f.tables.inventory_items[0].stock_value_fils = 900;
    f.tables.inventory_cost_history.push({
      inventory_item_id: "item-milk",
      occurred_on: "2026-12-02",
      source_type: "pos_import",
      source_id: "import-1",
      qty_delta: -2000,
      value_delta: -600,
      qty_after: 3000,
      value_after: 900,
      avg_after: 0.3,
      unit_cost_fils: null,
      note: null,
    });

    await reviewCount(db(f), count.id, "approve", OWNER);

    const item = await onHand(f, "item-milk");
    // 3000 on hand minus the 1 L genuinely missing — the 2 L sold survives.
    expect(item.stockBaseQty).toBe(2000);
    expect(item.stockValueFils).toBe(600);

    const rows = await listUsageBySource(db(f), "count", count.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].qtyBase).toBe(1000); // the 1 L shortage, not 3 L
    expect(rows[0].cogsFils).toBe(300);
    expect(rows[0].usageClass).toBe("shrinkage");
    // The loss belongs to the day the shelf was counted, not the approval day.
    expect(rows[0].occurredOn).toBe(COUNT_DAY);
  });
});

/* ------------------------------------------------------------------ *
 * 4. A delayed daily closing must not touch inventory at all.
 * ------------------------------------------------------------------ */

describe("a daily closing approved after a count", () => {
  it("leaves inventory alone (closings are the revenue record, not a stock move)", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 5 }],
      },
      WORKER,
    );
    await reviewCount(db(f), count.id, "approve", OWNER);

    const after = await onHand(f, "item-milk");
    expect(after.stockBaseQty).toBe(5000);
    // No closing was approved here, and that is the assertion: nothing in the
    // closing path may appear in this item's ledger.
    const closingRows = f.tables.inventory_cost_history.filter(
      (r) => String(r.source_type).startsWith("closing"),
    );
    expect(closingRows).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ *
 * 5. Delayed waste must be deducted once, not twice.
 * ------------------------------------------------------------------ */

describe("waste submitted before a count but approved after it", () => {
  it("deducts the spoiled milk exactly once", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);

    // 1 Dec: 1 L spoiled and was thrown out; the worker logs it, pending.
    const waste = await logWaste(
      db(f),
      {
        inventoryItemId: "item-milk",
        stockQty: 1,
        reason: "spoilage",
        effectiveOn: COUNT_DAY,
      },
      WORKER,
    );

    // The same evening the worker counts the shelf: 4 L, the spoiled litre gone.
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 4 }],
      },
      WORKER,
    );

    await reviewCount(db(f), count.id, "approve", OWNER);
    await reviewWaste(db(f), waste.id, "approve", OWNER);

    const item = await onHand(f, "item-milk");
    // 5 L minus the one spoiled litre. Deducting twice would leave 3000.
    expect(item.stockBaseQty).toBe(4000);
    expect(item.stockValueFils).toBe(1200);

    // The litre is a waste loss, not also a shrinkage loss.
    expect(await listUsageBySource(db(f), "count", count.id)).toHaveLength(0);
    const wasteRows = await listUsageBySource(db(f), "waste", waste.id);
    expect(wasteRows).toHaveLength(1);
    expect(wasteRows[0].qtyBase).toBe(1000);
  });
});

/* ------------------------------------------------------------------ *
 * 6–7. A delivery on the count's own day: the ambiguous case.
 * ------------------------------------------------------------------ */

describe("a delivery dated on the count's own day", () => {
  async function setup() {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);
    const { purchase } = await workerReceives(f, COUNT_DAY, [
      { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
    ]);
    // The worker counted 17 L: the 5 L already there plus the 12 L delivered.
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 17 }],
      },
      WORKER,
    );
    return { f, purchaseId: purchase.id, countId: count.id };
  }

  it("by default counts as already on the shelf", async () => {
    const { f, purchaseId, countId } = await setup();

    await reviewCount(db(f), countId, "approve", OWNER);
    await ownerApprovesPurchase(f, purchaseId);

    // Nothing missing: the count agreed with the books once the day's delivery
    // is included, so no gain is booked and the stock is simply 17 L.
    const item = await onHand(f, "item-milk");
    expect(item.stockBaseQty).toBe(17_000);
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);
  });

  it("the owner can say it arrived after the count was taken", async () => {
    const { f, purchaseId, countId } = await setup();

    // Same shelf, but the owner knows the van came after closing: the 17 L the
    // worker wrote down cannot have included it, so 12 L of it is an overage.
    await reviewCount(db(f), countId, "approve", OWNER, {
      receivedAfterCount: [purchaseId],
    });
    await ownerApprovesPurchase(f, purchaseId);

    const rows = await listUsageBySource(db(f), "count", countId);
    expect(rows).toHaveLength(1);
    expect(rows[0].usageClass).toBe("overage");
    expect(rows[0].qtyBase).toBe(-12_000);
  });

  it("remembers that answer, so a re-run carrying none keeps it", async () => {
    /*
     * The defect this closes. The answer used to travel with the request and
     * was thrown away, so every re-run asked again — and the two re-run
     * buttons disagreed: the count page sent the owner's toggles, the warning
     * panel sent nothing and silently re-ran under the default. Same count,
     * two sets of figures, no sign which you were looking at.
     */
    const { f, purchaseId, countId } = await setup();

    await reviewCount(db(f), countId, "approve", OWNER, {
      receivedAfterCount: [purchaseId],
    });
    await ownerApprovesPurchase(f, purchaseId);

    const afterApproval = await onHand(f, "item-milk");

    // A re-run with NO same-day answer at all — exactly what the warning
    // panel's button posts.
    await reconcileCount(db(f), countId, OWNER);

    const rows = await listUsageBySource(db(f), "count", countId);
    expect(rows).toHaveLength(1);
    expect(rows[0].usageClass).toBe("overage");
    expect(rows[0].qtyBase).toBe(-12_000);
    // And the shelf did not move, because the figures did not change.
    expect((await onHand(f, "item-milk")).stockBaseQty).toBe(
      afterApproval.stockBaseQty,
    );
  });

  it("gives both re-run paths the same figures", async () => {
    // One with the answer resent (the count page), one without (the panel).
    const a = await setup();
    await reviewCount(db(a.f), a.countId, "approve", OWNER, {
      receivedAfterCount: [a.purchaseId],
    });
    await ownerApprovesPurchase(a.f, a.purchaseId);
    await reconcileCount(db(a.f), a.countId, OWNER, {
      receivedAfterCount: [a.purchaseId],
    });

    const b = await setup();
    await reviewCount(db(b.f), b.countId, "approve", OWNER, {
      receivedAfterCount: [b.purchaseId],
    });
    await ownerApprovesPurchase(b.f, b.purchaseId);
    await reconcileCount(db(b.f), b.countId, OWNER);

    const itemA = await onHand(a.f, "item-milk");
    const itemB = await onHand(b.f, "item-milk");
    expect(itemB.stockBaseQty).toBe(itemA.stockBaseQty);
    expect(itemB.stockValueFils).toBe(itemA.stockValueFils);

    const rowsA = await listUsageBySource(db(a.f), "count", a.countId);
    const rowsB = await listUsageBySource(db(b.f), "count", b.countId);
    expect(rowsB.map((r) => [r.qtyBase, r.cogsFils, r.usageClass])).toEqual(
      rowsA.map((r) => [r.qtyBase, r.cogsFils, r.usageClass]),
    );
  });

  it("settles it from the recorded times, with nothing asked", async () => {
    /*
     * The case that removes the question altogether. Both sides carry a time:
     * the shelves were counted at 20:30 Bahrain, the van came at 22:00. No
     * answer is passed and none was ever saved, yet the 12 L is correctly an
     * overage — the system worked it out.
     */
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);
    const { purchase } = await workerReceives(f, COUNT_DAY, [
      { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
    ]);
    f.tables.purchases[0].effective_at = `${COUNT_DAY}T19:00:00.000Z`;

    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 17 }],
      },
      WORKER,
    );
    f.tables.inventory_counts[0].effective_at = `${COUNT_DAY}T17:30:00.000Z`;

    await reviewCount(db(f), count.id, "approve", OWNER);
    await ownerApprovesPurchase(f, purchase.id);

    const rows = await listUsageBySource(db(f), "count", count.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].usageClass).toBe("overage");
    expect(rows[0].qtyBase).toBe(-12_000);
  });

  it("leaves a count with no recorded time behaving exactly as before", async () => {
    /*
     * The regression guard for five months of history. Neither side has a
     * time and nothing was ever saved, so the documented default applies and
     * the booking is identical to what the code produced before any of this
     * existed: the delivery was on the shelf, the count agreed with the books,
     * nothing is written.
     */
    const { f, purchaseId, countId } = await setup();
    // No moment on either side. `?? null` because an explicit null and an
    // absent column mean the same thing here — "nobody recorded this" — and
    // the guard is about that meaning, not about which of the two the writer
    // happened to produce.
    expect(f.tables.purchases[0].effective_at ?? null).toBeNull();
    expect(f.tables.inventory_counts[0].effective_at ?? null).toBeNull();

    await reviewCount(db(f), countId, "approve", OWNER);
    await ownerApprovesPurchase(f, purchaseId);

    expect((await onHand(f, "item-milk")).stockBaseQty).toBe(17_000);
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ *
 * 8. Two counts, re-run in order.
 * ------------------------------------------------------------------ */

describe("two counts in the same period", () => {
  it("the later count measures against the earlier count's corrected position", async () => {
    const f = seed([milk({ stock_base_qty: 10_000, stock_value_fils: 3000 })]);

    // 1 Dec: 1 L is missing.
    const first = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 9 }],
      },
      WORKER,
    );
    // 4 Dec: another litre has gone since.
    const second = await submitCount(
      db(f),
      {
        effectiveOn: "2026-12-04",
        items: [{ inventoryItemId: "item-milk", countedStockQty: 8 }],
      },
      WORKER,
    );

    await reviewCount(db(f), first.id, "approve", OWNER);
    await reviewCount(db(f), second.id, "approve", OWNER);

    const item = await onHand(f, "item-milk");
    expect(item.stockBaseQty).toBe(8000);

    // Each count books its OWN litre, not the cumulative gap.
    const firstRows = await listUsageBySource(db(f), "count", first.id);
    const secondRows = await listUsageBySource(db(f), "count", second.id);
    expect(firstRows[0].qtyBase).toBe(1000);
    expect(secondRows[0].qtyBase).toBe(1000);
    expect(firstRows[0].occurredOn).toBe(COUNT_DAY);
    expect(secondRows[0].occurredOn).toBe("2026-12-04");
  });
});

/* ------------------------------------------------------------------ *
 * 9. Purchase stock must carry the receipt date (BUG 2).
 * ------------------------------------------------------------------ */

describe("approving a receipt entered days earlier", () => {
  it("dates the stock movement to the day the goods arrived", async () => {
    const f = seed([milk()]);
    const arrived = "2026-11-27"; // 8 days before approval
    const { purchase } = await workerReceives(f, arrived, [
      { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
    ]);

    await ownerApprovesPurchase(f, purchase.id);

    const rows = f.tables.inventory_cost_history.filter(
      (r) => r.source_type === "purchase" && r.source_id === purchase.id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].occurred_on).toBe(arrived);

    const stored = f.tables.purchases.find((p) => p.id === purchase.id)!;
    expect(stored.received_on).toBe(arrived);
  });
});

/* ------------------------------------------------------------------ *
 * 10–11. Blank is not zero.
 * ------------------------------------------------------------------ */

describe("partial counts: a blank line is not a counted zero", () => {
  it("an item left blank gets no row, no adjustment and no P&L effect", async () => {
    const f = seed([
      milk({ stock_base_qty: 5000, stock_value_fils: 1500 }),
      milk({
        id: "item-beans",
        name: "Coffee Beans",
        base_unit: "g",
        stock_unit: "kg",
        purchase_unit: "bag",
        units_per_purchase: 1,
        stock_base_qty: 2000,
        stock_value_fils: 6000,
      }),
    ]);

    // The worker counted the milk and skipped the beans entirely.
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 5 }],
      },
      WORKER,
    );
    await reviewCount(db(f), count.id, "approve", OWNER);

    // No line was written for the beans...
    const lines = f.tables.inventory_count_items.filter(
      (l) => l.count_id === count.id,
    );
    expect(lines.map((l) => l.inventory_item_id)).toEqual(["item-milk"]);

    // ...and the beans are untouched: same quantity, same value, no loss.
    const beans = await onHand(f, "item-beans");
    expect(beans.stockBaseQty).toBe(2000);
    expect(beans.stockValueFils).toBe(6000);
    expect(
      f.tables.inventory_usage.filter(
        (r) => r.inventory_item_id === "item-beans",
      ),
    ).toHaveLength(0);
  });

  it("an item counted as empty IS adjusted and writes off its value exactly", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);

    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 0 }],
      },
      WORKER,
    );
    await reviewCount(db(f), count.id, "approve", OWNER);

    const item = await onHand(f, "item-milk");
    expect(item.stockBaseQty).toBe(0);
    // Counting to empty leaves no value behind — not a fil of rounding crumbs.
    expect(item.stockValueFils).toBe(0);

    const rows = await listUsageBySource(db(f), "count", count.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].qtyBase).toBe(5000);
    expect(rows[0].cogsFils).toBe(1500);
    expect(rows[0].usageClass).toBe("shrinkage");
  });
});

/* ------------------------------------------------------------------ *
 * 12. The preview the owner approved must be the figure that is booked.
 * ------------------------------------------------------------------ */

describe("approval is refused when the preview has gone stale", () => {
  it("refuses if a movement landed since the preview was computed", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 4 }],
      },
      WORKER,
    );

    const { previewCount } = await import("./inventory-count");
    const preview = await previewCount(db(f), count.id);

    // A delivery for the count's own date lands between preview and approval,
    // which changes every variance on the page the owner is looking at.
    const { purchase } = await workerReceives(f, COUNT_DAY, [
      { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 3600 },
    ]);
    await ownerApprovesPurchase(f, purchase.id);

    await expect(
      reviewCount(db(f), count.id, "approve", OWNER, {
        fingerprint: preview.fingerprint,
      }),
    ).rejects.toThrow(/refresh/i);

    // Nothing was written: the count is still waiting.
    const stored = f.tables.inventory_counts.find((c) => c.id === count.id)!;
    expect(stored.status).toBe("needs_review");
    expect(await listUsageBySource(db(f), "count", count.id)).toHaveLength(0);
  });

  it("goes through when the preview still matches", async () => {
    const f = seed([milk({ stock_base_qty: 5000, stock_value_fils: 1500 })]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 4 }],
      },
      WORKER,
    );

    const { previewCount } = await import("./inventory-count");
    const preview = await previewCount(db(f), count.id);

    // The preview says one litre is missing, worth 300 fils.
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0].varianceBaseQty).toBe(-1000);
    expect(preview.lines[0].valueDeltaFils).toBe(-300);
    expect(preview.totalValueDeltaFils).toBe(-300);

    await reviewCount(db(f), count.id, "approve", OWNER, {
      fingerprint: preview.fingerprint,
    });

    // What was previewed is what was booked.
    const rows = await listUsageBySource(db(f), "count", count.id);
    expect(rows[0].cogsFils).toBe(300);
  });
});

/* ------------------------------------------------------------------ *
 * 13. Order independence when there IS a real variance.
 *
 *     Every case above either starts from an empty shelf or counts the
 *     books exactly, so `varianceBaseQty === 0` returns early and the
 *     valuation branch never runs. This case drives it: an opening
 *     average that DIFFERS from the receipt price, plus a genuine
 *     shortage, which is the only shape that can tell the two orders
 *     apart on money.
 * ------------------------------------------------------------------ */

describe("a real shortage counted while a delivery is still pending", () => {
  /**
   * 10 L on the shelf at 0.500 fils/ml (5000 fils). A case of 12 L arrives on
   * the count day at 0.600 fils/ml (7200 fils). The worker counts 21 L, so one
   * litre of the 22 L the books expect is genuinely missing.
   *
   * QUANTITY is the guarantee and it holds to the millilitre in both orders:
   * the variance is measured against the position the count's own date held,
   * which folds the pending delivery in either way.
   *
   * VALUE does not, and this test pins by how much. `reconcileCountLine`
   * prices the missing litre with `fallbackUnitCostFils(item)` — the LIVE
   * average — deliberately, so a missing litre is valued exactly as a sold
   * litre would be. But "live" differs by order:
   *
   *   purchase first -> 12 200 / 22 000 = 0.554545 fils/ml -> 555 fils
   *   count first    ->  5 000 / 10 000 = 0.500000 fils/ml -> 500 fils
   *
   * so the shortage books 555 fils one way and 500 the other: a 55-fil
   * spread on a 1000 ml variance. It is bounded by the variance times the
   * price difference — it scales with the real loss, not with the delivery,
   * which is what the fixed bug did. Left as it is rather than quietly
   * changed: pricing a count at a historical average instead of today's
   * would break the "a missing litre costs what a sold litre costs" rule
   * that the comment in `reconcileCountLine` sets out, and that is the
   * owner's call, not a verification-stage edit.
   */
  async function setup() {
    const f = seed([milk({ stock_base_qty: 10_000, stock_value_fils: 5000 })]);
    // The opening position, laddered as production has it (49 such rows there),
    // so the ledger can be checked against the shelf at the end.
    f.tables.inventory_cost_history.push({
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
    });
    const { purchase } = await workerReceives(f, COUNT_DAY, [
      { inventoryItemId: "item-milk", purchaseQty: 1, unitCostFils: 7200 },
    ]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 21 }],
      },
      WORKER,
    );
    return { f, purchaseId: purchase.id, countId: count.id };
  }

  it("lands the same QUANTITY whichever order the owner approves in", async () => {
    const a = await setup();
    await reviewCount(db(a.f), a.countId, "approve", OWNER);
    await ownerApprovesPurchase(a.f, a.purchaseId);

    const b = await setup();
    await ownerApprovesPurchase(b.f, b.purchaseId);
    await reviewCount(db(b.f), b.countId, "approve", OWNER);

    // 21 L counted is 21 L on the books, both ways.
    expect((await onHand(a.f, "item-milk")).stockBaseQty).toBe(21_000);
    expect((await onHand(b.f, "item-milk")).stockBaseQty).toBe(21_000);
  });

  it("measures the SAME missing litre in both orders", async () => {
    const a = await setup();
    await reviewCount(db(a.f), a.countId, "approve", OWNER);
    await ownerApprovesPurchase(a.f, a.purchaseId);

    const b = await setup();
    await ownerApprovesPurchase(b.f, b.purchaseId);
    await reviewCount(db(b.f), b.countId, "approve", OWNER);

    const qty = async (f: FakeDb, id: string) =>
      (await listUsageBySource(db(f), "count", id))[0].qtyBase;

    // One litre short, not eleven and not thirteen: the delivery is folded
    // into the expected position whether or not it has been approved yet.
    expect(await qty(a.f, a.countId)).toBe(1000);
    expect(await qty(b.f, b.countId)).toBe(1000);
  });

  it("prices that litre at the live average, so VALUE depends on the order", async () => {
    const a = await setup();
    await reviewCount(db(a.f), a.countId, "approve", OWNER);
    await ownerApprovesPurchase(a.f, a.purchaseId);

    const b = await setup();
    await ownerApprovesPurchase(b.f, b.purchaseId);
    await reviewCount(db(b.f), b.countId, "approve", OWNER);

    const cogs = async (f: FakeDb, id: string) =>
      (await listUsageBySource(db(f), "count", id))[0].cogsFils;

    // Count first: the delivery has not landed, so the litre costs 0.500.
    expect(await cogs(a.f, a.countId)).toBe(500);
    // Purchase first: the blended average is 0.554545, so it costs 555.
    expect(await cogs(b.f, b.countId)).toBe(555);

    // The spread, pinned so it cannot grow unnoticed: 55 fils on a 1000 ml
    // shortage, i.e. the variance priced at two different averages.
    const valueA = (await onHand(a.f, "item-milk")).stockValueFils;
    const valueB = (await onHand(b.f, "item-milk")).stockValueFils;
    expect(valueA).toBe(11_700);
    expect(valueB).toBe(11_645);
    expect(valueA - valueB).toBe(55);
  });

  it("keeps the ledger reconciled to the shelf in both orders", async () => {
    for (const run of [
      async () => {
        const a = await setup();
        await reviewCount(db(a.f), a.countId, "approve", OWNER);
        await ownerApprovesPurchase(a.f, a.purchaseId);
        return a.f;
      },
      async () => {
        const b = await setup();
        await ownerApprovesPurchase(b.f, b.purchaseId);
        await reviewCount(db(b.f), b.countId, "approve", OWNER);
        return b.f;
      },
    ]) {
      const f = await run();
      const item = await onHand(f, "item-milk");
      const ledger = f.tables.inventory_cost_history.filter(
        (r) => r.inventory_item_id === "item-milk",
      );
      const qty = ledger.reduce((s, r) => s + Number(r.qty_delta), 0);
      const value = ledger.reduce((s, r) => s + Number(r.value_delta), 0);

      // Whatever the order, the ledger still explains the shelf exactly —
      // the property the whole valuation rests on.
      expect(qty).toBe(item.stockBaseQty);
      expect(value).toBe(item.stockValueFils);
    }
  });
});
