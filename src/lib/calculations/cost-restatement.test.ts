import { describe, it, expect } from "vitest";
import {
  costingVarianceFils,
  effectiveCogsFils,
  effectiveBasisFils,
  findOverlaps,
  narrowedStart,
  originalBasisFils,
  overlapOf,
  periodsOverlap,
  restatedCogsFils,
  type RestatableRow,
} from "./cost-restatement";

function row(over: Partial<RestatableRow> = {}): RestatableRow {
  return {
    qtyBase: 100,
    cogsFils: 1000,
    originalCogsFils: null,
    restatedCogsFils: null,
    ...over,
  };
}

describe("restatedCogsFils", () => {
  it("costs a quantity at a flat rate, rounded to whole fils", () => {
    expect(restatedCogsFils(100, 2.972)).toBe(297);
    expect(restatedCogsFils(1, 0.54)).toBe(1); // rounds up from 0.54
    expect(restatedCogsFils(1000, 0.54)).toBe(540);
  });

  it("keeps a count overage negative", () => {
    // Stock FOUND at a count. Costed negative when it happened, and restating
    // it must stay negative or the Losses report would turn stock found into
    // stock lost.
    expect(restatedCogsFils(-50, 4)).toBe(-200);
  });

  it("refuses a negative rate", () => {
    expect(() => restatedCogsFils(100, -1)).toThrow(/negative/);
  });

  it("a zero rate is allowed — some packaging genuinely cost nothing", () => {
    expect(restatedCogsFils(100, 0)).toBe(0);
  });
});

describe("effectiveCogsFils — the one source of truth", () => {
  it("is the cost at the time when nothing restates the row", () => {
    expect(effectiveCogsFils(row())).toBe(1000);
  });

  it("is the restated figure once one applies", () => {
    expect(effectiveCogsFils(row({ restatedCogsFils: 297 }))).toBe(297);
  });

  it("uses a restated ZERO, rather than falling back", () => {
    // The bug a `||` would introduce: an item restated to free would silently
    // report its old cost.
    expect(effectiveCogsFils(row({ restatedCogsFils: 0 }))).toBe(0);
  });
});

describe("costingVarianceFils — display only, and exact", () => {
  it("is zero when nothing is restated", () => {
    expect(costingVarianceFils([row(), row()])).toBe(0);
  });

  it("is what the correction saved, positive when the new basis costs less", () => {
    const rows = [
      row({ cogsFils: 1000, originalCogsFils: 1000, restatedCogsFils: 297 }),
      row({ cogsFils: 500, originalCogsFils: 500, restatedCogsFils: 150 }),
    ];
    expect(costingVarianceFils(rows)).toBe(1053);
    expect(originalBasisFils(rows)).toBe(1500);
    expect(effectiveBasisFils(rows)).toBe(447);
  });

  it("goes negative when the correction costs MORE", () => {
    // Three audited items have averages BELOW what they should be once the
    // unit-conversion error is fixed, so a correction can raise cost.
    const rows = [
      row({ cogsFils: 100, originalCogsFils: 100, restatedCogsFils: 400 }),
    ];
    expect(costingVarianceFils(rows)).toBe(-300);
  });

  it("measures against the ORIGINAL basis, not the previous restatement", () => {
    // Restated twice. The variance the Profit page reports is always against
    // what the consumption actually cost, so reversing everything returns to a
    // variance of zero rather than to the middle figure.
    const rows = [
      row({ cogsFils: 1000, originalCogsFils: 1000, restatedCogsFils: 200 }),
    ];
    expect(costingVarianceFils(rows)).toBe(800);
  });

  it("the identity: variance is exactly the difference between the two bases", () => {
    const rows = [
      row({ qtyBase: 33, cogsFils: 271, originalCogsFils: 271, restatedCogsFils: 98 }),
      row({ qtyBase: -7, cogsFils: -58, originalCogsFils: -58, restatedCogsFils: -21 }),
      row({ qtyBase: 1, cogsFils: 9, originalCogsFils: 9, restatedCogsFils: 3 }),
      row({ qtyBase: 500, cogsFils: 4100, originalCogsFils: null, restatedCogsFils: null }),
    ];
    // Whole fils throughout, so this is exact — no tolerance.
    expect(costingVarianceFils(rows)).toBe(
      originalBasisFils(rows) - effectiveBasisFils(rows),
    );
    expect(costingVarianceFils(rows)).toBe(271 - 98 + (-58 - -21) + (9 - 3));
  });
});

describe("overlap — detected, never silently merged", () => {
  const july = { periodFrom: "2026-07-01", periodTo: "2026-07-31" };

  it("sees a shared day", () => {
    expect(
      periodsOverlap(july, { periodFrom: "2026-07-31", periodTo: "2026-08-15" }),
    ).toBe(true);
  });

  it("does not see adjacent periods as overlapping", () => {
    expect(
      periodsOverlap(july, { periodFrom: "2026-08-01", periodTo: "2026-08-31" }),
    ).toBe(false);
  });

  it("reports exactly which days are shared", () => {
    expect(
      overlapOf(july, { periodFrom: "2026-07-15", periodTo: "2026-08-15" }),
    ).toEqual({ periodFrom: "2026-07-15", periodTo: "2026-07-31" });
  });

  it("handles one period wholly inside another", () => {
    expect(
      overlapOf(july, { periodFrom: "2026-07-10", periodTo: "2026-07-12" }),
    ).toEqual({ periodFrom: "2026-07-10", periodTo: "2026-07-12" });
  });

  it("names every colliding restatement, not just the first", () => {
    const applied = [
      { id: "a", periodFrom: "2026-07-01", periodTo: "2026-07-10" },
      { id: "b", periodFrom: "2026-07-20", periodTo: "2026-07-25" },
      { id: "c", periodFrom: "2026-09-01", periodTo: "2026-09-30" },
    ];
    const found = findOverlaps(july, applied);
    expect(found.map((f) => f.restatement.id)).toEqual(["a", "b"]);
  });

  it("offers the day after an earlier period as a narrowed start", () => {
    expect(
      narrowedStart(july, { periodFrom: "2026-06-01", periodTo: "2026-07-10" }),
    ).toBe("2026-07-11");
  });

  it("crosses a month boundary correctly when narrowing", () => {
    expect(
      narrowedStart(
        { periodFrom: "2026-07-01", periodTo: "2026-09-30" },
        { periodFrom: "2026-07-01", periodTo: "2026-07-31" },
      ),
    ).toBe("2026-08-01");
  });

  it("offers nothing when the existing period already covers it all", () => {
    // The only choices left are to supersede it or to stop — narrowing would
    // leave an empty period, and the owner should be told so rather than shown
    // an impossible option.
    expect(
      narrowedStart(july, { periodFrom: "2026-06-01", periodTo: "2026-08-31" }),
    ).toBeNull();
  });
});
