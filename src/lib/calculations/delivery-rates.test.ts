import { describe, it, expect } from "vitest";
import { rateOn, commissionFils, bpsToPct } from "./delivery-rates";
import type { DeliveryPlatformRate } from "@/types/delivery";

function rate(
  effectiveFrom: string,
  commissionBps: number,
  fixedFeeFils = 0,
): DeliveryPlatformRate {
  return {
    id: `r-${effectiveFrom}`,
    platformId: "p1",
    effectiveFrom,
    commissionBps,
    fixedFeeFils,
    note: null,
    createdBy: null,
    createdAt: `${effectiveFrom}T00:00:00Z`,
  };
}

describe("rateOn", () => {
  const rates = [
    rate("2026-07-01", 1000),
    rate("2026-11-01", 1250),
    rate("2026-09-01", 1100),
  ];

  it("takes the latest rate starting on or before the date", () => {
    expect(rateOn(rates, "2026-10-15")?.commissionBps).toBe(1100);
  });

  it("applies a change from its own first day", () => {
    expect(rateOn(rates, "2026-11-01")?.commissionBps).toBe(1250);
    expect(rateOn(rates, "2026-10-31")?.commissionBps).toBe(1100);
  });

  it("is not confused by the order the rates arrive in", () => {
    const shuffled = [rates[1], rates[2], rates[0]];
    expect(rateOn(shuffled, "2026-08-01")?.commissionBps).toBe(1000);
  });

  it("returns null before the first recorded rate, not a zero rate", () => {
    // A zero would book no commission and look like a platform that takes
    // nothing — which is what Keeta and Beanz did when seeded at 0%.
    expect(rateOn(rates, "2026-06-30")).toBeNull();
  });

  it("returns null when nothing is recorded at all", () => {
    expect(rateOn([], "2026-10-15")).toBeNull();
  });

  it("agrees with the database rule on the Beanz case", () => {
    // Configured at 12.5% today, but 10.00% applied through October. With the
    // rate dated, October reads 10% and only November reads 12.5%.
    const beanz = [rate("2026-07-01", 1000), rate("2026-11-01", 1250)];
    expect(rateOn(beanz, "2026-10-31")?.commissionBps).toBe(1000);
    expect(rateOn(beanz, "2026-11-01")?.commissionBps).toBe(1250);
  });
});

describe("commissionFils", () => {
  it("charges the percentage on gross", () => {
    expect(commissionFils(100_000, 0, 1250, 0)).toBe(12_500);
  });

  it("charges the fixed fee once per order", () => {
    expect(commissionFils(100_000, 10, 1000, 150)).toBe(10_000 + 1_500);
  });

  it("rounds the percentage to whole fils", () => {
    // 10.5% of 1 999 = 209.895
    expect(commissionFils(1_999, 0, 1050, 0)).toBe(210);
  });

  it("is zero on a day with no sales and no orders", () => {
    expect(commissionFils(0, 0, 1250, 150)).toBe(0);
  });
});

describe("bpsToPct", () => {
  it("reads basis points as a percentage", () => {
    expect(bpsToPct(1250)).toBe(12.5);
    expect(bpsToPct(1000)).toBe(10);
    expect(bpsToPct(0)).toBe(0);
  });
});
