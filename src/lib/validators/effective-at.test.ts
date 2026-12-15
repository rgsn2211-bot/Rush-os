/**
 * A recorded moment must agree with the business date it is filed under.
 *
 * These two fields answer different questions — which day's profit the loss
 * belongs to, and what order things happened in within that day — and a record
 * where they contradict has no single honest reading. Rather than pick one, the
 * save is refused and a person decides.
 */

import { describe, expect, it } from "vitest";
import {
  assertEffectiveAtMatches,
  effectiveAt,
  effectiveAtMismatch,
} from "./effective-at";
import { bahrainInstant } from "@/lib/dates";
import {
  inventoryCountCreateSchema,
  inventoryCountEditSchema,
} from "./inventory-count";
import {
  purchaseReceiveSchema,
  workerPurchaseCreateSchema,
} from "./inventory";

const ITEM = "11111111-1111-4111-8111-111111111111";

describe("effectiveAtMismatch", () => {
  it("passes a moment that falls on its business date", () => {
    const at = bahrainInstant("2026-12-04", "20:30")!;
    expect(effectiveAtMismatch(at, "2026-12-04", "count")).toBeNull();
  });

  it("compares in Bahrain time, not UTC", () => {
    /*
     * 01:00 on the 4th in Bahrain is 22:00Z on the 3rd. Comparing UTC dates
     * would reject a count taken just after midnight — one of the likeliest
     * real cases, since that is when a late close gets entered.
     */
    const at = bahrainInstant("2026-12-04", "01:00")!;
    expect(at).toBe("2026-12-03T22:00:00.000Z");
    expect(effectiveAtMismatch(at, "2026-12-04", "count")).toBeNull();
  });

  it("names both values when they contradict", () => {
    const at = bahrainInstant("2026-12-05", "09:00")!;
    const problem = effectiveAtMismatch(at, "2026-12-04", "count");
    expect(problem).toContain("2026-12-05");
    expect(problem).toContain("2026-12-04");
  });

  it("accepts an unrecorded moment, whichever way it is spelled", () => {
    // The historical case, and the one that must never be forced: 157 purchase
    // rows and every existing count have no time at all.
    expect(effectiveAtMismatch(null, "2026-12-04", "count")).toBeNull();
    expect(effectiveAtMismatch(undefined, "2026-12-04", "count")).toBeNull();
  });

  it("says nothing when there is no business date to compare against", () => {
    // The service re-checks once the date's fallback has been applied.
    expect(effectiveAtMismatch("2026-12-04T17:30:00Z", null, "count")).toBeNull();
  });

  it("ignores a value that is not an instant rather than guessing", () => {
    // The schema refuses these; the check does not get to invent a verdict.
    expect(effectiveAtMismatch("not a time", "2026-12-04", "count")).toBeNull();
  });
});

describe("assertEffectiveAtMatches", () => {
  it("throws with the message, so a service refuses before writing", () => {
    expect(() =>
      assertEffectiveAtMatches("2026-12-05T06:00:00Z", "2026-12-04", "delivery"),
    ).toThrow(/2026-12-05/);
  });

  it("is silent on an agreeing pair and on an absent moment", () => {
    expect(() =>
      assertEffectiveAtMatches("2026-12-04T17:30:00Z", "2026-12-04", "count"),
    ).not.toThrow();
    expect(() =>
      assertEffectiveAtMatches(null, "2026-12-04", "count"),
    ).not.toThrow();
  });
});

describe("the effectiveAt field", () => {
  it("takes what bahrainInstant produces", () => {
    expect(effectiveAt.safeParse(bahrainInstant("2026-12-04", "20:30")).success)
      .toBe(true);
  });

  it("refuses a bare date or a local-looking time", () => {
    expect(effectiveAt.safeParse("2026-12-04").success).toBe(false);
    expect(effectiveAt.safeParse("2026-12-04 20:30").success).toBe(false);
  });
});

describe("the schemas that carry it", () => {
  const line = { inventoryItemId: ITEM, countedStockQty: 3 };

  it("refuses a count whose time lands on another day", () => {
    const r = inventoryCountCreateSchema.safeParse({
      effectiveOn: "2026-12-04",
      effectiveAt: "2026-12-05T09:00:00Z",
      items: [line],
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      // On the field, so the form marks the input the owner has to fix.
      expect(r.error.issues[0].path).toEqual(["effectiveAt"]);
    }
  });

  it("accepts a count with no time at all", () => {
    expect(
      inventoryCountCreateSchema.safeParse({
        effectiveOn: "2026-12-04",
        items: [line],
      }).success,
    ).toBe(true);
  });

  it("lets an edit clear a time with an explicit null", () => {
    // Different from omitting it: omitted leaves a recorded moment alone,
    // null erases one the owner knows to be wrong.
    const r = inventoryCountEditSchema.safeParse({
      effectiveAt: null,
      items: [line],
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.effectiveAt).toBeNull();
  });

  it("applies the same rule to a worker's delivery", () => {
    const base = {
      mode: "supplier_delivery" as const,
      items: [{ inventoryItemId: ITEM, purchaseQty: 2, unitCostFils: 500 }],
    };
    expect(
      workerPurchaseCreateSchema.safeParse({
        ...base,
        purchasedOn: "2026-12-04",
        effectiveAt: "2026-12-06T09:00:00Z",
      }).success,
    ).toBe(false);
    expect(
      workerPurchaseCreateSchema.safeParse({
        ...base,
        purchasedOn: "2026-12-04",
        effectiveAt: bahrainInstant("2026-12-04", "08:15"),
      }).success,
    ).toBe(true);
  });

  it("applies it to receiving an order, against the ARRIVAL date", () => {
    /*
     * The one schema where the business date is not `purchasedOn`.
     * `purchased_on` on an order is the day it was PLACED, which can be weeks
     * earlier; what the time has to agree with is the day the goods came.
     * Comparing against the order date instead would refuse every ordinary
     * receipt of an order placed in advance.
     */
    const base = { items: [{ purchaseItemId: ITEM, purchaseQty: 2 }] };

    expect(
      purchaseReceiveSchema.safeParse({
        ...base,
        receivedOn: "2026-12-04",
        effectiveAt: bahrainInstant("2026-12-04", "08:15"),
      }).success,
    ).toBe(true);

    expect(
      purchaseReceiveSchema.safeParse({
        ...base,
        receivedOn: "2026-12-04",
        effectiveAt: "2026-12-06T09:00:00Z",
      }).success,
    ).toBe(false);

    // And a receipt that says neither is still a receipt: the forms prefill
    // both, but nothing here demands them.
    expect(purchaseReceiveSchema.safeParse(base).success).toBe(true);
  });

  it("accepts what the receive panels actually send at midnight", () => {
    /*
     * 00:30 in Bahrain is 21:30 UTC the PREVIOUS day. A worker logging a late
     * delivery sends that instant with today's Bahrain date beside it, and the
     * pair has to pass — a UTC comparison would reject the shop's own
     * midnight.
     */
    const at = bahrainInstant("2026-12-04", "00:30");
    expect(at).toBe("2026-12-03T21:30:00.000Z");
    expect(
      purchaseReceiveSchema.safeParse({
        items: [{ purchaseItemId: ITEM, purchaseQty: 1 }],
        receivedOn: "2026-12-04",
        effectiveAt: at,
      }).success,
    ).toBe(true);
  });
});
