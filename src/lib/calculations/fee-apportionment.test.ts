import { describe, it, expect } from "vitest";
import {
  daysInclusive,
  apportionToPeriod,
  windowOverlapsPeriod,
  paymentWindow,
} from "./fee-apportionment";
import { monthBoundsOf, resolvePeriod } from "@/lib/dates";

const OCT = monthBoundsOf("2026-10-01");
const NOV = monthBoundsOf("2026-11-01");
const DEC = monthBoundsOf("2026-12-01");

describe("daysInclusive", () => {
  it("counts a single day as one", () => {
    expect(daysInclusive("2026-10-05", "2026-10-05")).toBe(1);
  });

  it("counts both ends", () => {
    expect(daysInclusive("2026-10-01", "2026-10-31")).toBe(31);
  });

  it("crosses a month boundary", () => {
    expect(daysInclusive("2026-10-25", "2026-11-05")).toBe(12);
  });
});

describe("apportionToPeriod", () => {
  it("gives the whole amount to a period that contains the window", () => {
    const w = { from: "2026-10-05", to: "2026-10-20" };
    expect(apportionToPeriod(25_000, w, OCT)).toBe(25_000);
  });

  it("gives nothing to a period the window misses", () => {
    const w = { from: "2026-10-05", to: "2026-10-20" };
    expect(apportionToPeriod(25_000, w, NOV)).toBe(0);
    expect(apportionToPeriod(25_000, w, DEC)).toBe(0);
  });

  it("splits a straddling invoice by days, not by its end date", () => {
    // 25 Oct – 5 Nov: 7 days in October, 5 in November.
    const w = { from: "2026-10-25", to: "2026-11-05" };
    const oct = apportionToPeriod(12_000, w, OCT);
    const nov = apportionToPeriod(12_000, w, NOV);
    expect(oct).toBe(7_000);
    expect(nov).toBe(5_000);
    // The old behaviour — bucket on period_to — put all 12 000 in November.
    expect(nov).not.toBe(12_000);
  });

  it("sums to the whole amount across the months it spans", () => {
    // An awkward amount over an awkward window: the slices must still add up.
    const w = { from: "2026-10-14", to: "2026-12-03" };
    const amount = 99_499;
    const parts = [OCT, NOV, DEC].map((p) => apportionToPeriod(amount, w, p));
    expect(parts.reduce((a, b) => a + b, 0)).toBe(amount);
  });

  it("sums to the whole amount day by day", () => {
    // The strongest form of the same property: every single day of the window
    // is its own period, and the 12 slices still reconstruct the fee exactly.
    const w = { from: "2026-10-25", to: "2026-11-05" };
    const amount = 25_000;
    let total = 0;
    for (let d = 25; d <= 31; d++) {
      total += apportionToPeriod(amount, w, resolvePeriod(`2026-10-${d}`, `2026-10-${d}`));
    }
    for (let d = 1; d <= 5; d++) {
      const day = `2026-11-0${d}`;
      total += apportionToPeriod(amount, w, resolvePeriod(day, day));
    }
    expect(total).toBe(amount);
  });

  it("never creates money on a window longer than the report", () => {
    // A year's subscription read one month at a time.
    const w = { from: "2026-01-01", to: "2026-12-31" };
    const amount = 300_000;
    let total = 0;
    for (let m = 1; m <= 12; m++) {
      total += apportionToPeriod(
        amount,
        w,
        monthBoundsOf(`2026-${String(m).padStart(2, "0")}-01`),
      );
    }
    expect(total).toBe(amount);
  });

  it("handles a one-day window inside the period", () => {
    const w = { from: "2026-10-09", to: "2026-10-09" };
    expect(apportionToPeriod(4_321, w, OCT)).toBe(4_321);
  });

  it("returns zero for a reversed window rather than a negative share", () => {
    const w = { from: "2026-10-20", to: "2026-10-05" };
    expect(apportionToPeriod(25_000, w, OCT)).toBe(0);
  });
});

describe("windowOverlapsPeriod", () => {
  it("is true when they touch on a single day", () => {
    expect(windowOverlapsPeriod({ from: "2026-10-31", to: "2026-11-09" }, OCT)).toBe(true);
    expect(windowOverlapsPeriod({ from: "2026-09-01", to: "2026-10-01" }, OCT)).toBe(true);
  });

  it("is false a day either side", () => {
    expect(windowOverlapsPeriod({ from: "2026-11-01", to: "2026-11-09" }, OCT)).toBe(false);
    expect(windowOverlapsPeriod({ from: "2026-09-01", to: "2026-09-30" }, OCT)).toBe(false);
  });
});

describe("paymentWindow", () => {
  const base = { createdAt: "2026-11-20T08:30:00Z" };

  it("makes a payout a single day", () => {
    expect(
      paymentWindow({
        ...base,
        kind: "payout",
        receivedOn: "2026-11-09",
        periodFrom: null,
        periodTo: null,
      }),
    ).toEqual({ from: "2026-11-09", to: "2026-11-09" });
  });

  it("makes a commission its invoice period", () => {
    expect(
      paymentWindow({
        ...base,
        kind: "commission",
        receivedOn: null,
        periodFrom: "2026-10-25",
        periodTo: "2026-11-05",
      }),
    ).toEqual({ from: "2026-10-25", to: "2026-11-05" });
  });

  it("anchors a dateless row to the day it was recorded, not to nowhere", () => {
    // 187 payouts and an unknown number of commissions were recorded with no
    // dates at all. Dropping them is what hid them from every period.
    expect(
      paymentWindow({
        ...base,
        kind: "commission",
        receivedOn: null,
        periodFrom: null,
        periodTo: null,
      }),
    ).toEqual({ from: "2026-11-20", to: "2026-11-20" });
    expect(
      paymentWindow({
        ...base,
        kind: "payout",
        receivedOn: null,
        periodFrom: null,
        periodTo: null,
      }),
    ).toEqual({ from: "2026-11-20", to: "2026-11-20" });
  });

  it("fills a half-open commission period from the end it has", () => {
    expect(
      paymentWindow({
        ...base,
        kind: "commission",
        receivedOn: null,
        periodFrom: "2026-10-01",
        periodTo: null,
      }),
    ).toEqual({ from: "2026-10-01", to: "2026-10-01" });
  });

  it("straightens a reversed period instead of returning an empty window", () => {
    expect(
      paymentWindow({
        ...base,
        kind: "commission",
        receivedOn: null,
        periodFrom: "2026-11-05",
        periodTo: "2026-10-25",
      }),
    ).toEqual({ from: "2026-10-25", to: "2026-11-05" });
  });
});
