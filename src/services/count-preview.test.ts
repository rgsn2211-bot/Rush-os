import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  submitCount,
  previewCount,
  reviewCount,
  COUNT_PREVIEW_STALE,
} from "./inventory-count";
import { recordWorkerPurchase } from "./purchases";
import { listUsageBySource } from "@/repositories/inventory-usage";
import { getInventoryItem } from "@/repositories/inventory-items";

/**
 * The review page must show the money BEFORE the owner approves — and it has to
 * be the same money the approval books.
 *
 * Before this, `valueCell` on the count detail page returned `—` until the count
 * was already approved and there was no total anywhere on the page: the owner
 * was approving a quantity variance with no idea what it would cost. The audit
 * found coffee written off as shrinkage through that screen without the figure
 * ever being shown (`docs/audit/INVENTORY-COUNT-ACCURACY.md`).
 *
 * `previewCount` answers it, and these tests hold it to three promises:
 *
 *  1. The preview is what gets booked — line for line and in total.
 *  2. An item nobody counted is named as not counted, never treated as zero.
 *  3. A delivery dated on the count's own day is surfaced, because no rule can
 *     infer from a date whether the van came before or after closing.
 *
 * Plus the one that makes it safe to show at all: the preview writes nothing.
 */

const OWNER = "owner-1";
const WORKER = "worker-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

const COUNT_DAY = "2026-12-01";
const APPROVAL_DAY = "2026-12-05";

function item(over: Record<string, unknown>) {
  return {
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

/** 5 L of milk on the books at 0.3 fils/ml. */
const MILK = item({
  id: "item-milk",
  name: "Fresh Milk",
  base_unit: "ml",
  stock_unit: "L",
  base_per_stock: 1000,
  purchase_unit: "case",
  units_per_purchase: 12,
  stock_base_qty: 5000,
  stock_value_fils: 1500,
});

/** 100 cups on the books at 20 fils each. */
const CUPS = item({
  id: "item-cups",
  name: "8oz Cups",
  stock_base_qty: 100,
  stock_value_fils: 2000,
  purchase_unit: "sleeve",
  units_per_purchase: 50,
});

/** On the shelf, deliberately left off every count below. */
const LIDS = item({
  id: "item-lids",
  name: "8oz Lids",
  stock_base_qty: 400,
  stock_value_fils: 1200,
});

function seed(items: Record<string, unknown>[], suppliers: Row[] = []) {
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
    suppliers,
    cash_movements: [],
    profiles: [{ id: WORKER, display_name: "Sara" }],
  });
}

type Row = Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${APPROVAL_DAY}T07:00:00Z`));
});

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ *
 * The preview is the booking.
 * ------------------------------------------------------------------ */

describe("the money shown before approval is the money booked", () => {
  /**
   * A shortage and a surplus on the same count, so the total is a net of two
   * figures pulling opposite ways — the case where a preview computed by a
   * second, nearly-identical code path would drift without any test noticing.
   */
  it("matches line for line and in total", async () => {
    const f = seed([MILK, CUPS]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [
          // 1 L short of the 5 L on the books: −1000 ml at 0.3 = −300 fils.
          { inventoryItemId: "item-milk", countedStockQty: 4 },
          // 10 cups more than the books say: +10 at 20 = +200 fils.
          { inventoryItemId: "item-cups", countedStockQty: 110 },
        ],
      },
      WORKER,
    );

    const preview = await previewCount(db(f), count.id);

    const byItem = new Map(
      preview.lines.map((l) => [l.inventoryItemId, l] as const),
    );
    expect(byItem.get("item-milk")!.varianceBaseQty).toBe(-1000);
    expect(byItem.get("item-milk")!.valueDeltaFils).toBe(-300);
    expect(byItem.get("item-cups")!.varianceBaseQty).toBe(10);
    expect(byItem.get("item-cups")!.valueDeltaFils).toBe(200);
    expect(preview.totalValueDeltaFils).toBe(-100);
    expect(preview.countedItems).toBe(2);

    await reviewCount(db(f), count.id, "approve", OWNER, {
      fingerprint: preview.fingerprint,
    });

    // Every previewed line is on the books at the previewed figure. The usage
    // ledger carries COGS as a positive cost, so a loss is the sign flip.
    const booked = await listUsageBySource(db(f), "count", count.id);
    const bookedByItem = new Map(
      booked.map((r) => [r.inventoryItemId, r] as const),
    );
    expect(bookedByItem.get("item-milk")!.cogsFils).toBe(300);
    expect(bookedByItem.get("item-cups")!.cogsFils).toBe(-200);
    expect(booked.reduce((s, r) => s + -r.cogsFils, 0)).toBe(
      preview.totalValueDeltaFils,
    );

    // And the stored line values, which the approved page then shows.
    const lines = f.tables.inventory_count_items.filter(
      (l) => l.count_id === count.id,
    );
    expect(
      lines.reduce((s, l) => s + Number(l.value_fils), 0),
    ).toBe(preview.totalValueDeltaFils);
  });

  it("writes nothing — the preview is safe to show on page load", async () => {
    const f = seed([MILK, CUPS, LIDS]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 4 }],
      },
      WORKER,
    );

    const before = {
      stock: { ...(await getInventoryItem(db(f), "item-milk"))! },
      history: f.tables.inventory_cost_history.length,
      usage: f.tables.inventory_usage.length,
      lineValues: f.tables.inventory_count_items.map((l) => l.value_fils),
      status: f.tables.inventory_counts.find((c) => c.id === count.id)!.status,
    };

    await previewCount(db(f), count.id);
    await previewCount(db(f), count.id, { receivedAfterCount: ["anything"] });

    expect(await getInventoryItem(db(f), "item-milk")).toEqual(before.stock);
    expect(f.tables.inventory_cost_history).toHaveLength(before.history);
    expect(f.tables.inventory_usage).toHaveLength(before.usage);
    expect(f.tables.inventory_count_items.map((l) => l.value_fils)).toEqual(
      before.lineValues,
    );
    expect(
      f.tables.inventory_counts.find((c) => c.id === count.id)!.status,
    ).toBe(before.status);
  });
});

/* ------------------------------------------------------------------ *
 * Not counted is not zero.
 * ------------------------------------------------------------------ */

describe("items the worker did not count", () => {
  it("names them instead of treating them as empty", async () => {
    const f = seed([MILK, CUPS, LIDS]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 5 }],
      },
      WORKER,
    );

    const preview = await previewCount(db(f), count.id);

    expect(preview.countedItems).toBe(1);
    expect(preview.uncounted.map((u) => u.id).sort()).toEqual([
      "item-cups",
      "item-lids",
    ]);
    // With the names and units the review page needs to list them.
    expect(preview.uncounted.find((u) => u.id === "item-lids")).toEqual({
      id: "item-lids",
      name: "8oz Lids",
      stockUnit: "pc",
    });

    await reviewCount(db(f), count.id, "approve", OWNER, {
      fingerprint: preview.fingerprint,
    });

    // Untouched: an item nobody counted must not be adjusted or written off.
    const lids = (await getInventoryItem(db(f), "item-lids"))!;
    expect(lids.stockBaseQty).toBe(400);
    expect(lids.stockValueFils).toBe(1200);
    const booked = await listUsageBySource(db(f), "count", count.id);
    expect(booked.map((r) => r.inventoryItemId)).not.toContain("item-lids");
  });

  it("counts an item recorded as zero, and does not list it as uncounted", async () => {
    const f = seed([MILK, CUPS]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        // The shelf really is empty — a different fact from not looking.
        items: [{ inventoryItemId: "item-cups", countedStockQty: 0 }],
      },
      WORKER,
    );

    const preview = await previewCount(db(f), count.id);

    expect(preview.uncounted.map((u) => u.id)).toEqual(["item-milk"]);
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0].inventoryItemId).toBe("item-cups");
    // The whole 100 cups written off, exactly: value lands on zero with no
    // rounding crumb left behind.
    expect(preview.lines[0].valueDeltaFils).toBe(-2000);

    await reviewCount(db(f), count.id, "approve", OWNER, {
      fingerprint: preview.fingerprint,
    });
    const cups = (await getInventoryItem(db(f), "item-cups"))!;
    expect(cups.stockBaseQty).toBe(0);
    expect(cups.stockValueFils).toBe(0);
  });
});

/* ------------------------------------------------------------------ *
 * The same-day delivery nobody can date.
 * ------------------------------------------------------------------ */

describe("a delivery dated on the count's own day", () => {
  async function setup() {
    const f = seed(
      [MILK],
      [{ id: "sup-1", name: "Al Noor Dairy", status: "approved" }],
    );
    // 2 L arrive on the count's own date and are still in review.
    const { purchase } = await recordWorkerPurchase(
      db(f),
      {
        purchasedOn: COUNT_DAY,
        isPaid: false,
        supplierId: "sup-1",
        mode: "supplier_delivery",
        items: [
          {
            inventoryItemId: "item-milk",
            purchaseQty: 2 / 12,
            unitCostFils: 3600,
          },
        ],
      },
      WORKER,
    );
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        // The worker counted 7 L: the 5 on the books plus the 2 delivered.
        items: [{ inventoryItemId: "item-milk", countedStockQty: 7 }],
      },
      WORKER,
    );
    return { f, countId: count.id, purchaseId: purchase.id };
  }

  it("is surfaced by name so the owner can say when it arrived", async () => {
    const { f, countId, purchaseId } = await setup();

    const preview = await previewCount(db(f), countId);

    expect(preview.sameDayReceipts).toHaveLength(1);
    expect(preview.sameDayReceipts[0]).toMatchObject({
      purchaseId,
      supplierName: "Al Noor Dairy",
      purchasedOn: COUNT_DAY,
      // Not on the books yet — which is itself worth showing.
      status: "needs_review",
      href: `/owner/purchases/${purchaseId}`,
    });

    // It is also named in the pending panel, with the item and the quantity.
    expect(preview.pending).toHaveLength(1);
    expect(preview.pending[0]).toMatchObject({
      kind: "purchase",
      sourceId: purchaseId,
      itemName: "Fresh Milk",
      stockUnit: "L",
      basePerStock: 1000,
      qtyDelta: 2000,
    });
  });

  it("defaults to on the shelf when counted, so nothing is lost or gained", async () => {
    const { f, countId } = await setup();

    const preview = await previewCount(db(f), countId);

    expect(preview.lines[0].expectedBaseQty).toBe(7000);
    expect(preview.lines[0].varianceBaseQty).toBe(0);
    expect(preview.totalValueDeltaFils).toBe(0);
  });

  it("leaves the goods out when the owner says it arrived after the count", async () => {
    const { f, countId, purchaseId } = await setup();

    const preview = await previewCount(db(f), countId, {
      receivedAfterCount: [purchaseId],
    });

    // The shelf should then have held 5 L, so the 7 counted is a 2 L surplus
    // — and the owner sees that before deciding, not after.
    expect(preview.lines[0].expectedBaseQty).toBe(5000);
    expect(preview.lines[0].varianceBaseQty).toBe(2000);
    expect(preview.totalValueDeltaFils).toBe(600);

    // The two answers are different previews, so a fingerprint from one cannot
    // approve the other.
    const asShelved = await previewCount(db(f), countId);
    expect(preview.fingerprint).not.toBe(asShelved.fingerprint);
  });
});

/* ------------------------------------------------------------------ *
 * A refused approval must leave the books exactly as they were.
 *
 * Approving a count is a sequence of writes, not one statement: the shelf,
 * the cost ledger, the usage ledger, each line's value and finally the
 * status. There is no transaction around them, so the protection that has to
 * hold is ORDERING — every read and the staleness check happen first, and the
 * status flips last. A stale preview must therefore be refused with nothing
 * written at all, not half-applied.
 * ------------------------------------------------------------------ */

describe("an approval refused as stale writes nothing", () => {
  async function setup() {
    const f = seed([MILK]);
    const count = await submitCount(
      db(f),
      {
        effectiveOn: COUNT_DAY,
        items: [{ inventoryItemId: "item-milk", countedStockQty: 4 }],
      },
      WORKER,
    );
    // The owner opens the page and sees one litre missing, worth 300 fils.
    const stale = await previewCount(db(f), count.id);
    expect(stale.lines[0].varianceBaseQty).toBe(-1000);
    expect(stale.totalValueDeltaFils).toBe(-300);

    // Then a delivery recorded for the count's own day turns up — the shelf
    // should have held 17 L, so the 4 counted is a far bigger shortage than
    // the figure on screen.
    await recordWorkerPurchase(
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
    return { f, countId: count.id, stale };
  }

  it("refuses the approval and says to refresh", async () => {
    const { f, countId, stale } = await setup();

    await expect(
      reviewCount(db(f), countId, "approve", OWNER, {
        fingerprint: stale.fingerprint,
      }),
    ).rejects.toThrow(COUNT_PREVIEW_STALE);
  });

  it("leaves the shelf, both ledgers and the status untouched", async () => {
    const { f, countId, stale } = await setup();

    await expect(
      reviewCount(db(f), countId, "approve", OWNER, {
        fingerprint: stale.fingerprint,
      }),
    ).rejects.toThrow();

    // The shelf did not move.
    const item = await getInventoryItem(db(f), "item-milk");
    expect(item!.stockBaseQty).toBe(5000);
    expect(item!.stockValueFils).toBe(1500);

    // Neither ledger gained a row, so no COGS and no valuation changed.
    expect(
      f.tables.inventory_cost_history.filter((r) => r.source_type === "count"),
    ).toHaveLength(0);
    expect(await listUsageBySource(db(f), "count", countId)).toHaveLength(0);

    // The line still carries no value, and the count is still waiting.
    // (submitCount writes no value_fils at all; the column defaults to 0 in
    // Postgres, which supabase/tests/count_reconciliation.sql holds. What
    // matters here is that the refused approval did not write one.)
    const line = f.tables.inventory_count_items.find(
      (r) => r.count_id === countId,
    )!;
    expect(Number(line.value_fils ?? 0)).toBe(0);
    expect(
      f.tables.inventory_counts.find((r) => r.id === countId)!.status,
    ).toBe("needs_review");
  });

  it("goes through once the owner refreshes, booking the figure now shown", async () => {
    const { f, countId } = await setup();

    // Refusing is not a dead end: the refreshed page shows the real shortage.
    const fresh = await previewCount(db(f), countId);
    expect(fresh.lines[0].expectedBaseQty).toBe(17_000);
    expect(fresh.lines[0].varianceBaseQty).toBe(-13_000);

    await reviewCount(db(f), countId, "approve", OWNER, {
      fingerprint: fresh.fingerprint,
    });

    // And what the owner saw on the refreshed page is what was booked.
    const rows = await listUsageBySource(db(f), "count", countId);
    expect(rows).toHaveLength(1);
    expect(rows[0].qtyBase).toBe(13_000);
    expect(rows[0].cogsFils).toBe(-fresh.lines[0].valueDeltaFils);
    expect(
      f.tables.inventory_counts.find((r) => r.id === countId)!.status,
    ).toBe("approved");
  });
});
