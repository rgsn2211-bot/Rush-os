import { describe, it, expect } from "vitest";
import {
  avgAfterFils,
  annotateCostHistory,
  AVG_JUMP_PCT,
  type CostFlagKind,
} from "./cost-history";
import type { InventoryCostHistory } from "@/types/inventory";

let seq = 0;
function row(over: Partial<InventoryCostHistory> = {}): InventoryCostHistory {
  seq += 1;
  return {
    id: `h${seq}`,
    seq,
    inventoryItemId: "item-1",
    occurredOn: "2026-07-05",
    sourceType: "purchase",
    sourceId: "p1",
    qtyDelta: 0,
    valueDeltaFils: 0,
    qtyAfter: 0,
    valueAfterFils: 0,
    avgAfterFils: null,
    unitCostFils: null,
    note: null,
    createdAt: "2026-07-05T00:00:00Z",
    ...over,
  };
}

/** A receipt, with the running position it left. */
function receipt(
  qty: number,
  value: number,
  after: { qty: number; value: number },
  unitCostFils: number,
): InventoryCostHistory {
  return row({
    qtyDelta: qty,
    valueDeltaFils: value,
    qtyAfter: after.qty,
    valueAfterFils: after.value,
    avgAfterFils: avgAfterFils(after.qty, after.value),
    unitCostFils,
  });
}

const kinds = (flags: { kind: CostFlagKind }[]) => flags.map((f) => f.kind);

describe("avgAfterFils", () => {
  it("is the quotient of the position", () => {
    expect(avgAfterFils(24000, 1000)).toBeCloseTo(1000 / 24000, 12);
  });

  it("is null at zero quantity, not 0", () => {
    // 0 would read as "this item is free" in the one column the owner uses to
    // judge cost.
    expect(avgAfterFils(0, 0)).toBeNull();
  });

  it("is positive for a negative position", () => {
    // Quantity and value are both negative, so the quotient is the rate the
    // shortfall is carried at — what the next receipt settles against.
    expect(avgAfterFils(-10, -5000)).toBe(500);
  });
});

describe("annotateCostHistory — the rules that found the real errors", () => {
  const item = { unitsPerPurchase: 12, basePerStock: 1000 };

  it("carries the previous row's average forward as 'average before'", () => {
    const rows = [
      receipt(24000, 1000, { qty: 24000, value: 1000 }, 500),
      receipt(24000, 1200, { qty: 48000, value: 2200 }, 600),
    ];
    const out = annotateCostHistory(rows, item);
    expect(out[0].avgBeforeFils).toBeNull(); // nothing before the first
    expect(out[1].avgBeforeFils).toBe(out[0].avgAfterFils);
  });

  it("does not carry a stale average past a pre-history row", () => {
    // A backfilled row has no known position. The next row's "average before"
    // must be unknown rather than the figure from two rows up, which was never
    // the average immediately before it.
    const rows = [
      receipt(24000, 1000, { qty: 24000, value: 1000 }, 500),
      row({ sourceType: "count", qtyAfter: null, valueAfterFils: null, avgAfterFils: null }),
      receipt(24000, 1200, { qty: 48000, value: 2200 }, 600),
    ];
    const out = annotateCostHistory(rows, item);
    expect(out[2].avgBeforeFils).toBeNull();
  });

  it("flags a receipt at no cost", () => {
    const out = annotateCostHistory(
      [receipt(1000, 0, { qty: 1000, value: 0 }, 0)],
      { unitsPerPurchase: 20, basePerStock: 50 },
    );
    expect(kinds(out[0].flags)).toContain("zero_cost");
  });

  it("flags Fairy Dish Soap: a pack size entered as a piece count", () => {
    // 1 bottle at 800 fils was entered as 400 pieces at 2.000 each. The cost
    // implies 1 purchase unit; the quantity says 400.
    const out = annotateCostHistory(
      [receipt(400, 800, { qty: 400, value: 800 }, 800)],
      { unitsPerPurchase: 1, basePerStock: 1 },
    );
    expect(kinds(out[0].flags)).toContain("unit_mismatch");
    expect(out[0].flags.find((f) => f.kind === "unit_mismatch")!.message).toMatch(
      /pack size/i,
    );
  });

  it("does not flag a correct conversion", () => {
    // 2 cases x 12 units x 1000 ml = 24 000 ml for 2 x 500 fils.
    const out = annotateCostHistory(
      [receipt(24000, 1000, { qty: 24000, value: 1000 }, 500)],
      item,
    );
    expect(kinds(out[0].flags)).not.toContain("unit_mismatch");
  });

  it("flags Arwa Water: a price far off this item's own normal", () => {
    // Three receipts near 100 fils/pc and one at 490.
    const rows = [
      receipt(6, 600, { qty: 6, value: 600 }, 600),
      receipt(6, 600, { qty: 12, value: 1200 }, 600),
      receipt(6, 2940, { qty: 18, value: 4140 }, 2940),
    ];
    const out = annotateCostHistory(rows, { unitsPerPurchase: 6, basePerStock: 1 });
    expect(kinds(out[0].flags)).not.toContain("off_median");
    expect(kinds(out[2].flags)).toContain("off_median");
    // 2940 for 6 bottles is 490 per bottle against a usual 100 — 4.9x.
    const message = out[2].flags.find((f) => f.kind === "off_median")!.message;
    expect(message).toMatch(/490 fils per base unit/);
    expect(message).toMatch(/usual 100/);
    expect(message).toMatch(/4\.9x/);
  });

  it("flags an average that jumps on one movement", () => {
    const rows = [
      receipt(1000, 1000, { qty: 1000, value: 1000 }, 1000), // avg 1
      receipt(1000, 3000, { qty: 2000, value: 4000 }, 3000), // avg 2 — +100%
    ];
    const out = annotateCostHistory(rows, { unitsPerPurchase: 1, basePerStock: 1000 });
    expect(kinds(out[1].flags)).toContain("avg_jump");
  });

  it("leaves an ordinary price change alone", () => {
    // A move under the threshold is just a supplier changing their price.
    const rows = [
      receipt(1000, 1000, { qty: 1000, value: 1000 }, 1000),
      receipt(1000, 1100, { qty: 2000, value: 2100 }, 1100), // avg 1 -> 1.05
    ];
    const out = annotateCostHistory(rows, { unitsPerPurchase: 1, basePerStock: 1000 });
    expect(kinds(out[1].flags)).not.toContain("avg_jump");
    expect(AVG_JUMP_PCT).toBe(25);
  });

  it("flags Vanila Powder: an average above the highest price ever paid", () => {
    // The shape no sequence of purchases can produce. 1000 g at 6.1 fils/g,
    // half consumed, then a count revalues what is left to 6.5375 — which is
    // exactly how three live items got averages nobody could explain.
    const rows = [
      receipt(1000, 6100, { qty: 1000, value: 6100 }, 6100),
      row({
        sourceType: "pos_import",
        qtyDelta: -500,
        valueDeltaFils: -3050,
        qtyAfter: 500,
        valueAfterFils: 3050,
        avgAfterFils: avgAfterFils(500, 3050),
      }),
      row({
        sourceType: "count",
        qtyDelta: 0,
        valueDeltaFils: 219,
        qtyAfter: 500,
        valueAfterFils: 3269,
        avgAfterFils: avgAfterFils(500, 3269),
      }),
    ];
    const out = annotateCostHistory(rows, { unitsPerPurchase: 1, basePerStock: 1000 });
    expect(kinds(out[0].flags)).not.toContain("above_highest");
    expect(kinds(out[1].flags)).not.toContain("above_highest");
    expect(kinds(out[2].flags)).toContain("above_highest");
    expect(out[2].flags.find((f) => f.kind === "above_highest")!.message).toMatch(
      /count revaluation can/,
    );
  });

  it("does not flag an average that merely equals the highest price", () => {
    // One purchase: the average IS that price. Float noise must not make this
    // look like a revaluation.
    const out = annotateCostHistory(
      [receipt(3, 1000, { qty: 3, value: 1000 }, 1000)],
      { unitsPerPurchase: 3, basePerStock: 1 },
    );
    expect(kinds(out[0].flags)).not.toContain("above_highest");
  });

  it("says nothing about an item with one ordinary receipt", () => {
    // The flags are a prompt to look. One clean purchase has nothing to look at,
    // and an owner who sees warnings everywhere stops reading them.
    const out = annotateCostHistory(
      [receipt(24000, 1000, { qty: 24000, value: 1000 }, 500)],
      item,
    );
    expect(out[0].flags).toEqual([]);
  });

  it("handles an empty history", () => {
    expect(annotateCostHistory([], item)).toEqual([]);
  });
});
