import { describe, it, expect } from "vitest";
import {
  purchaseCreateSchema,
  purchaseApproveSchema,
  purchaseOrderCreateSchema,
  workerPurchaseCreateSchema,
  freeOfChargeMessage,
} from "./inventory";

const ITEM = "11111111-1111-4111-8111-111111111111";
const LINE = "22222222-2222-4222-8222-222222222222";

/**
 * Three purchases sat pending at zero cost on 2026-12-04 — 11,400 ml of fresh
 * milk, 5,000 ml of cream, 4,000 ml of ice cream, all at 0. Approving them
 * would have added 20,400 units at no value and dragged the weighted average of
 * the second-largest COGS item towards zero, mis-costing every later sale.
 *
 * They are omissions, not gifts. But free stock does exist — a supplier
 * replacing spoiled milk, a roaster's samples — and refusing every zero would
 * push that into a fake 0.001, or into not recording the stock at all.
 */
describe("a received line needs a cost, or an explicit statement that it was free", () => {
  const purchase = (line: Record<string, unknown>) =>
    purchaseCreateSchema.safeParse({ items: [{ inventoryItemId: ITEM, purchaseQty: 2, ...line }] });

  it("refuses a zero cost, and says what to do about it", () => {
    const r = purchase({ unitCostFils: 0 });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0].message).toBe(freeOfChargeMessage);
    // Pointed at the cost field, so the form marks the right input.
    expect(r.error!.issues[0].path).toContain("unitCostFils");
  });

  it("accepts a zero cost that is stated to be free", () => {
    expect(purchase({ unitCostFils: 0, freeOfCharge: true }).success).toBe(true);
  });

  it("accepts an ordinary cost without the flag", () => {
    expect(purchase({ unitCostFils: 500 }).success).toBe(true);
  });

  it("accepts a cost below one fil, which is normal here", () => {
    // Milk at 0.00054 BHD/ml and lids at 0.00533 BHD/pc are real rates: the
    // guard must catch zero without catching fractions.
    expect(purchase({ unitCostFils: 0.54 }).success).toBe(true);
  });

  it("refuses a cost and the free flag together", () => {
    const r = purchase({ unitCostFils: 500, freeOfCharge: true });
    expect(r.success).toBe(false);
    expect(r.error!.issues[0].message).toMatch(/cannot be free and cost/i);
  });

  it("guards approval too, which is where stock actually gets its value", () => {
    const bad = purchaseApproveSchema.safeParse({
      items: [{ purchaseItemId: LINE, unitCostFils: 0 }],
    });
    expect(bad.success).toBe(false);
    expect(bad.error!.issues[0].message).toBe(freeOfChargeMessage);

    const ok = purchaseApproveSchema.safeParse({
      items: [{ purchaseItemId: LINE, unitCostFils: 0, freeOfCharge: true }],
    });
    expect(ok.success).toBe(true);
  });

  it("leaves a worker's submission alone — the worker does not know costs", () => {
    // A worker records what arrived; the owner enters the cost at approval,
    // where the guard catches it. Blocking the worker would just stop
    // deliveries being recorded.
    const r = workerPurchaseCreateSchema.safeParse({
      mode: "supplier_delivery",
      items: [{ inventoryItemId: ITEM, purchaseQty: 2 }],
    });
    expect(r.success).toBe(true);
    expect(r.data!.items[0].unitCostFils).toBe(0);
  });

  it("leaves an order alone — an expected price may genuinely be unknown", () => {
    const r = purchaseOrderCreateSchema.safeParse({
      items: [{ inventoryItemId: ITEM, purchaseQty: 2 }],
    });
    expect(r.success).toBe(true);
    // An order touches no stock and no cash, so a zero here costs nothing. It
    // becomes a received line, and gets checked, only on receipt.
    expect(r.data!.items[0].unitCostFils).toBe(0);
  });
});
