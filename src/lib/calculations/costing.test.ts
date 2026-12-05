import { describe, it, expect } from "vitest";
import {
  purchaseToBaseQty,
  stockToBaseQty,
  receiveStock,
  reverseReceipt,
  averageUnitCostFils,
  consumeStock,
  consumeStockAllowNegative,
  reconcileCount,
  recipeCostFils,
  grossMargin,
  type StockState,
} from "./costing";

describe("unit conversion", () => {
  it("converts purchase units to base units (same stock & base unit)", () => {
    expect(purchaseToBaseQty(2, 12)).toBe(24); // 2 cases x 12 L, basePerStock defaults to 1
    expect(purchaseToBaseQty(1, 1000)).toBe(1000); // 1 case x 1000 units
  });

  it("applies basePerStock when stock and base units differ", () => {
    // 2 bags, 25 kg/bag, 1000 g/kg -> 50 000 g
    expect(purchaseToBaseQty(2, 25, 1000)).toBe(50000);
    // 1 case of 6 bottles, 750 ml/bottle -> 4500 ml
    expect(purchaseToBaseQty(1, 6, 750)).toBe(4500);
  });

  it("rejects a non-positive conversion factor", () => {
    expect(() => purchaseToBaseQty(1, 0)).toThrow();
    expect(() => purchaseToBaseQty(1, 5, 0)).toThrow();
  });

  it("converts counted stock units to base units", () => {
    expect(stockToBaseQty(3, 100)).toBe(300); // 3 bags of 100 pieces
    expect(stockToBaseQty(2.5, 1000)).toBe(2500); // 2.5 kg in grams
    expect(stockToBaseQty(0, 100)).toBe(0); // counted empty
    expect(stockToBaseQty(7)).toBe(7); // stock unit IS the base unit
    expect(() => stockToBaseQty(1, 0)).toThrow();
  });
});

describe("weighted-average cost", () => {
  const empty: StockState = { baseQty: 0, valueFils: 0 };

  it("first receipt sets the average to its own cost", () => {
    const s = receiveStock(empty, 10, 5000); // 10 L worth 5.000 BHD
    expect(averageUnitCostFils(s)).toBe(500); // 0.500 BHD per L
  });

  it("blends two receipts at different prices", () => {
    // 10 L at 500 fils/L  +  10 L at 700 fils/L  -> avg 600 fils/L
    let s = receiveStock(empty, 10, 5000);
    s = receiveStock(s, 10, 7000);
    expect(s.baseQty).toBe(20);
    expect(s.valueFils).toBe(12000);
    expect(averageUnitCostFils(s)).toBe(600);
  });

  it("average cost of empty stock is 0", () => {
    expect(averageUnitCostFils(empty)).toBe(0);
  });

  it("consuming returns COGS at the current average", () => {
    let s = receiveStock(empty, 20, 12000); // avg 600 fils/L
    const { state, cogsFils } = consumeStock(s, 5);
    expect(cogsFils).toBe(3000); // 5 x 600
    expect(state.baseQty).toBe(15);
    expect(state.valueFils).toBe(9000);
    s = state;
    expect(averageUnitCostFils(s)).toBe(600); // average unchanged by consumption
  });

  it("emptying stock leaves no leftover fils", () => {
    // A price that does not divide evenly per unit.
    const s = receiveStock(empty, 3, 1000); // avg 333.33 fils/L
    const first = consumeStock(s, 1); // rounds to 333
    expect(first.cogsFils).toBe(333);
    const second = consumeStock(first.state, 2); // takes the rest exactly
    expect(second.state.baseQty).toBe(0);
    expect(second.state.valueFils).toBe(0);
    expect(first.cogsFils + second.cogsFils).toBe(1000); // total COGS == total cost
  });

  it("rejects consuming more than on hand", () => {
    const s = receiveStock(empty, 5, 5000);
    expect(() => consumeStock(s, 6)).toThrow();
  });
});

describe("reverseReceipt", () => {
  const empty: StockState = { baseQty: 0, valueFils: 0 };

  it("undoes a receipt exactly", () => {
    const s = receiveStock(empty, 10, 5000);
    expect(reverseReceipt(s, 10, 5000)).toEqual(empty);
  });

  it("leaves the average untouched when stock remains", () => {
    // Two receipts at the same rate; take one back.
    let s = receiveStock(empty, 10, 5000);
    s = receiveStock(s, 10, 5000);
    const back = reverseReceipt(s, 10, 5000);
    expect(back.baseQty).toBe(10);
    expect(averageUnitCostFils(back)).toBe(500);
  });

  it("goes negative rather than inventing inventory", () => {
    // Received 10 L for 5.000 BHD and sold the lot, so the item is empty. The
    // old `Math.max(0, …)` left 0 / 0 here, which quietly destroyed 5.000 BHD
    // of recorded cost and left the item's average wrong from then on.
    const sold: StockState = { baseQty: 0, valueFils: 0 };
    const back = reverseReceipt(sold, 10, 5000);
    expect(back.baseQty).toBe(-10);
    expect(back.valueFils).toBe(-5000);
  });

  it("keeps value = average x quantity through zero", () => {
    // The invariant consumeStockAllowNegative maintains deliberately, so a
    // later receipt self-corrects instead of carrying the error forward.
    const sold: StockState = { baseQty: 0, valueFils: 0 };
    const back = reverseReceipt(sold, 10, 5000);
    const after = receiveStock(back, 15, 7500); // same 500 fils/L rate
    expect(after.baseQty).toBe(5);
    expect(after.valueFils).toBe(2500);
    expect(averageUnitCostFils(after)).toBe(500);
  });

  it("is the exact inverse of receiveStock for any position", () => {
    const start: StockState = { baseQty: -7, valueFils: -3500 };
    expect(reverseReceipt(receiveStock(start, 4, 2000), 4, 2000)).toEqual(start);
  });

  it("rejects a non-positive quantity or a negative value", () => {
    expect(() => reverseReceipt(empty, 0, 100)).toThrow();
    expect(() => reverseReceipt(empty, -1, 100)).toThrow();
    expect(() => reverseReceipt(empty, 1, -100)).toThrow();
  });
});

describe("inventory count reconciliation", () => {
  const empty: StockState = { baseQty: 0, valueFils: 0 };

  it("a shortage sets stock down and reports a negative variance (loss)", () => {
    // 20 L on hand worth 12.000 BHD (avg 600 fils/L); counted only 15 L.
    const current = receiveStock(empty, 20, 12000);
    const { state, varianceFils } = reconcileCount(current, 15, 0);
    expect(state.baseQty).toBe(15);
    expect(state.valueFils).toBe(9000); // 15 x 600
    expect(varianceFils).toBe(-3000); // lost 5 L x 600
  });

  it("an overage sets stock up and reports a positive variance (gain)", () => {
    const current = receiveStock(empty, 20, 12000); // avg 600 fils/L
    const { state, varianceFils } = reconcileCount(current, 25, 0);
    expect(state.baseQty).toBe(25);
    expect(state.valueFils).toBe(15000); // 25 x 600
    expect(varianceFils).toBe(3000); // gained 5 L x 600
  });

  it("matching the count leaves value unchanged (zero variance)", () => {
    const current = receiveStock(empty, 20, 12000);
    const { state, varianceFils } = reconcileCount(current, 20, 0);
    expect(state).toEqual(current);
    expect(varianceFils).toBe(0);
  });

  it("counting to zero writes off all remaining value", () => {
    const current = receiveStock(empty, 3, 1000); // odd per-unit cost
    const { state, varianceFils } = reconcileCount(current, 0, 0);
    expect(state.baseQty).toBe(0);
    expect(state.valueFils).toBe(0);
    expect(varianceFils).toBe(-1000);
  });

  it("falls back to the default cost when there is no prior stock", () => {
    // Nothing on hand, but a count finds 10 units; value them at default cost.
    const { state, varianceFils } = reconcileCount(empty, 10, 250);
    expect(state.baseQty).toBe(10);
    expect(state.valueFils).toBe(2500); // 10 x 250
    expect(varianceFils).toBe(2500);
  });

  it("rejects a negative counted quantity", () => {
    expect(() => reconcileCount(empty, -1, 0)).toThrow();
  });
});

describe("consumeStockAllowNegative", () => {
  it("behaves exactly like consumeStock while stock covers the quantity", () => {
    const current: StockState = { baseQty: 100, valueFils: 5000 };
    const a = consumeStockAllowNegative(current, 40, 999);
    const b = consumeStock(current, 40);
    expect(a).toEqual(b);
  });

  it("goes negative past on-hand: empties value exactly, costs shortfall at fallback", () => {
    // 10 on hand worth 500 (avg 50); consume 25 with fallback 60/unit.
    const { state, cogsFils } = consumeStockAllowNegative(
      { baseQty: 10, valueFils: 500 },
      25,
      60,
    );
    expect(cogsFils).toBe(500 + 15 * 60); // 1400
    expect(state.baseQty).toBe(-15);
    expect(state.valueFils).toBe(-900); // invariant: value = fallback x qty
  });

  it("receiving after negative self-corrects the average", () => {
    const negative: StockState = { baseQty: -15, valueFils: -900 };
    const next = receiveStock(negative, 20, 1200); // 20 units @ 60
    expect(next.baseQty).toBe(5);
    expect(next.valueFils).toBe(300); // clean 60/unit again
    expect(averageUnitCostFils(next)).toBe(60);
  });

  it("consumes entirely at fallback when stock is already zero or negative", () => {
    const fromZero = consumeStockAllowNegative(
      { baseQty: 0, valueFils: 0 },
      8,
      75,
    );
    expect(fromZero.cogsFils).toBe(600);
    expect(fromZero.state).toEqual({ baseQty: -8, valueFils: -600 });

    const fromNegative = consumeStockAllowNegative(
      { baseQty: -5, valueFils: -300 },
      10,
      60,
    );
    expect(fromNegative.cogsFils).toBe(600);
    expect(fromNegative.state).toEqual({ baseQty: -15, valueFils: -900 });
  });

  it("rounds the shortfall cost once (no per-unit rounding drift)", () => {
    // Shortfall of 3 units at 33.4 fils -> round(100.2) = 100, not 3 x 33.
    const { cogsFils } = consumeStockAllowNegative(
      { baseQty: 0, valueFils: 0 },
      3,
      33.4,
    );
    expect(cogsFils).toBe(100);
  });

  it("rejects non-positive quantity and negative fallback cost", () => {
    expect(() =>
      consumeStockAllowNegative({ baseQty: 5, valueFils: 100 }, 0, 10),
    ).toThrow();
    expect(() =>
      consumeStockAllowNegative({ baseQty: 5, valueFils: 100 }, 1, -1),
    ).toThrow();
  });
});

describe("recipe cost and margin", () => {
  it("sums ingredient costs (qty x unit cost), rounded per line", () => {
    // Flat White-ish: 18 g espresso @ 16 fils/g + 0.15 L milk @ 380 fils/L
    const cost = recipeCostFils([
      { qtyBase: 18, unitCostFils: 16 }, // 288
      { qtyBase: 0.15, unitCostFils: 380 }, // 57
      { qtyBase: 1, unitCostFils: 30 }, // cup 30
      { qtyBase: 1, unitCostFils: 20 }, // lid 20
    ]);
    expect(cost).toBe(395);
  });

  it("computes gross margin in fils and percent", () => {
    const { marginFils, marginPct } = grossMargin(1400, 395);
    expect(marginFils).toBe(1005);
    expect(Math.round(marginPct)).toBe(72);
  });

  it("margin percent is 0 when price is 0", () => {
    expect(grossMargin(0, 100).marginPct).toBe(0);
  });
});
