import { describe, it, expect } from "vitest";
import {
  countSanityWarning,
  COUNT_WARN_MULTIPLE,
} from "./count-sanity";

/**
 * The warning has one hard constraint: it must not leak the expected amount.
 * Counting is blind, and a guard that says "we expected 3" turns a count into a
 * confirmation. These tests hold the rule to that as well as to its arithmetic.
 */
describe("countSanityWarning", () => {
  /** 1 bottle = 2850 ml of syrup; the books say 3 bottles are on the shelf. */
  const syrup = { expectedBaseQty: 8550, basePerStock: 2850 };

  it("says nothing about an ordinary count", () => {
    expect(countSanityWarning({ countedStockQty: 3, ...syrup })).toBeNull();
    expect(countSanityWarning({ countedStockQty: 5, ...syrup })).toBeNull();
    // Even a sizeable discrepancy is a count, not a typo — that is what the
    // owner's review page is for.
    expect(countSanityWarning({ countedStockQty: 12, ...syrup })).toBeNull();
  });

  it("asks when the number is the wrong size altogether", () => {
    // The actual mistake: 2850 typed into a box that counts bottles.
    const w = countSanityWarning({ countedStockQty: 2850, ...syrup });
    expect(w).not.toBeNull();
    expect(w!.factor).toBe(950);
    expect(w!.impliedBaseQty).toBe(8_122_500);
  });

  it("never carries the expected amount, only a rounded multiple", () => {
    const w = countSanityWarning({ countedStockQty: 2850, ...syrup })!;
    // Everything the caller could put on screen.
    expect(Object.keys(w).sort()).toEqual([
      "countedStockQty",
      "factor",
      "impliedBaseQty",
    ]);
    expect(Object.values(w)).not.toContain(syrup.expectedBaseQty);
    // A rounded multiple cannot be inverted back to the expected figure: the
    // same factor comes out of a range of expected amounts.
    expect(
      countSanityWarning({ countedStockQty: 2850, expectedBaseQty: 8549, basePerStock: 2850 })!
        .factor,
    ).toBe(950);
  });

  it("triggers exactly at the threshold, not before", () => {
    const at = COUNT_WARN_MULTIPLE * 3; // 10x the 3 bottles on the books
    expect(
      countSanityWarning({ countedStockQty: at, ...syrup })!.factor,
    ).toBe(COUNT_WARN_MULTIPLE);
    expect(
      countSanityWarning({ countedStockQty: at - 0.1, ...syrup }),
    ).toBeNull();
  });

  it("falls back to the pack size when the books say nothing", () => {
    // Stock at zero — common here, and stock is allowed to go negative — so
    // there is no ratio. A bottle count at or above 2850 is base units typed
    // into a bottle box.
    const empty = { expectedBaseQty: 0, basePerStock: 2850 };
    const w = countSanityWarning({ countedStockQty: 2850, ...empty })!;
    expect(w.factor).toBeNull();
    expect(w.impliedBaseQty).toBe(8_122_500);
    expect(countSanityWarning({ countedStockQty: 4, ...empty })).toBeNull();
    expect(
      countSanityWarning({ countedStockQty: 2850, expectedBaseQty: -500, basePerStock: 2850 }),
    ).not.toBeNull();
  });

  it("leaves items counted in their own base unit alone", () => {
    // Cups: 1 pc = 1 pc. 4000 cups is a big delivery, not a unit mix-up, and
    // there is no second unit to confuse it with.
    expect(
      countSanityWarning({
        countedStockQty: 4000,
        expectedBaseQty: 0,
        basePerStock: 1,
      }),
    ).toBeNull();
  });

  it("ignores blanks, zeros and nonsense", () => {
    expect(countSanityWarning({ countedStockQty: 0, ...syrup })).toBeNull();
    expect(countSanityWarning({ countedStockQty: -5, ...syrup })).toBeNull();
    expect(countSanityWarning({ countedStockQty: NaN, ...syrup })).toBeNull();
  });
});
