import { describe, it, expect } from "vitest";
import {
  inventoryItemCreateSchema,
  inventoryItemUpdateSchema,
  sameUnitConversionMessage,
} from "./inventory";

/**
 * "1 pc = 100 pc" must not be storable.
 *
 * Two production items were configured exactly that way — Black Gloves at
 * 1 pc = 100 pc, Cookies Bag at 1 pc = 1000 pc. The owner meant a box of 100
 * and a pack of 1000, but both unit fields said `pc`, so every screen told the
 * worker to count in `pc` while the number was read as boxes. 200 gloves
 * counted recorded 20,000, which is one of the "large unexplained jumps" the
 * audit set out to explain (`docs/audit/INVENTORY-COUNT-ACCURACY.md`).
 *
 * Unlike the free-of-charge guard there is no honest reading to confirm, so it
 * is refused rather than made confirmable.
 */

const gloves = {
  name: "Black Gloves",
  baseUnit: "pc",
  stockUnit: "pc",
  basePerStock: 100,
  purchaseUnit: "box",
  unitsPerPurchase: 10,
};

function messages(result: { success: boolean; error?: unknown }): string[] {
  if (result.success) return [];
  const err = result.error as { issues: { message: string; path: unknown[] }[] };
  return err.issues.map((i) => i.message);
}

describe("the same-unit conversion guard", () => {
  it("refuses a conversion between a unit and itself", () => {
    const result = inventoryItemCreateSchema.safeParse(gloves);
    expect(result.success).toBe(false);
    expect(messages(result)).toContain(sameUnitConversionMessage);
  });

  it("points at the conversion field, which is what the owner must change", () => {
    const result = inventoryItemCreateSchema.safeParse(gloves);
    const err = (result as { error: { issues: { path: unknown[] }[] } }).error;
    expect(err.issues.some((i) => i.path[0] === "basePerStock")).toBe(true);
  });

  it("ignores the letter case and stray spaces", () => {
    expect(
      inventoryItemCreateSchema.safeParse({
        ...gloves,
        stockUnit: " PC ",
        baseUnit: "pc",
      }).success,
    ).toBe(false);
  });

  it("accepts the same unit when there is genuinely no conversion", () => {
    // Cups: 1 pc = 1 pc. Common and correct — 25 items are like this.
    expect(
      inventoryItemCreateSchema.safeParse({ ...gloves, basePerStock: 1 })
        .success,
    ).toBe(true);
  });

  it("accepts the fixed configuration: name the unit for what is counted", () => {
    // What Black Gloves should say — 1 box = 100 pc.
    expect(
      inventoryItemCreateSchema.safeParse({ ...gloves, stockUnit: "box" })
        .success,
    ).toBe(true);
  });

  it("leaves every real conversion alone", () => {
    for (const units of [
      { stockUnit: "kg", baseUnit: "g", basePerStock: 1000 },
      { stockUnit: "L", baseUnit: "ml", basePerStock: 1000 },
      { stockUnit: "btl", baseUnit: "ml", basePerStock: 2850 },
      { stockUnit: "bag", baseUnit: "pc", basePerStock: 50 },
    ]) {
      expect(
        inventoryItemCreateSchema.safeParse({ ...gloves, ...units }).success,
      ).toBe(true);
    }
  });

  it("applies to an edit as well as a creation", () => {
    // The item form submits all three unit fields together, so this is the
    // path an owner would actually hit.
    const result = inventoryItemUpdateSchema.safeParse({
      stockUnit: "pc",
      baseUnit: "pc",
      basePerStock: 1000,
    });
    expect(result.success).toBe(false);
    expect(messages(result)).toContain(sameUnitConversionMessage);
  });

  it("does not block an edit that leaves the units out", () => {
    // Changing a minimum level must not be held hostage to the unit fields.
    expect(
      inventoryItemUpdateSchema.safeParse({ minBaseQty: 500 }).success,
    ).toBe(true);
    expect(
      inventoryItemUpdateSchema.safeParse({ basePerStock: 100 }).success,
    ).toBe(true);
  });
});
