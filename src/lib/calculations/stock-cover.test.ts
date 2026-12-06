import { describe, it, expect } from "vitest";
import {
  stockCoverOf,
  tiedUpStockOf,
  idleStockOf,
  OVERSTOCK_COVER_DAYS,
  STOCK_VALUE_FLOOR_FILS,
  type StockCoverInput,
  type TiedUpLine,
} from "./stock-cover";

const input = (over: Partial<StockCoverInput> = {}): StockCoverInput => ({
  ratePerDay: 10,
  stockBaseQty: 300,
  stockValueFils: 30000,
  leadTimeDays: 0,
  safetyDays: 0,
  ...over,
});

describe("stockCoverOf", () => {
  it("leaves an item inside its target alone", () => {
    // 300 units at 10 a day is 30 days of cover against a 90-day target.
    const c = stockCoverOf(input());
    expect(c.status).toBe("moving");
    expect(c.coverDays).toBe(30);
    expect(c.excessValueFils).toBe(0);
  });

  it("flags stock past the target and prices only the part above it", () => {
    // 1,200 units at 10 a day is 120 days; the target keeps 900, so 300 units
    // — a quarter of the stock, and a quarter of its value — are excess.
    const c = stockCoverOf(
      input({ stockBaseQty: 1200, stockValueFils: 120000 }),
    );
    expect(c.status).toBe("overstocked");
    expect(c.coverDays).toBe(120);
    expect(c.targetCoverDays).toBe(OVERSTOCK_COVER_DAYS);
    expect(c.excessBaseQty).toBe(300);
    expect(c.excessValueFils).toBe(30000);
  });

  it("is exactly at the boundary at the target, not over it", () => {
    const c = stockCoverOf(input({ stockBaseQty: 900 }));
    expect(c.status).toBe("moving");
    expect(c.coverDays).toBe(90);
  });

  it("raises the target for a slow supplier rather than calling it overstock", () => {
    // 45 days of lead time and a 30-day buffer: 105 days of cover is prudent,
    // not excess, and the shop should not be told to stop buying it.
    const c = stockCoverOf(
      input({ stockBaseQty: 1050, leadTimeDays: 45, safetyDays: 30 }),
    );
    expect(c.targetCoverDays).toBe(105);
    expect(c.status).toBe("moving");
  });

  it("calls stock with no consumption at all not moving, for its whole value", () => {
    const c = stockCoverOf(input({ ratePerDay: 0, stockValueFils: 24000 }));
    expect(c.status).toBe("not_moving");
    expect(c.coverDays).toBeNull();
    expect(c.excessValueFils).toBe(24000);
  });

  it("ignores an item barely over its target, however much the item is worth", () => {
    // 8oz HotCup on 2026-12-06: 529 pieces worth 37.030 BHD against 158 used
    // in thirty days. Ninety days of cover keeps 474 of them, so the shop is
    // over by 55 pieces — 3.850 BHD. True, and not what this page is for.
    const c = stockCoverOf({
      ratePerDay: 158 / 30,
      stockBaseQty: 529,
      stockValueFils: 37030,
      leadTimeDays: 4,
      safetyDays: 0,
    });
    expect(c.status).toBe("moving");
    expect(c.excessValueFils).toBe(0);
    // ...and it is over the target, which is why the floor has to do the work.
    expect(c.coverDays!).toBeGreaterThan(c.targetCoverDays);
  });

  it("says nothing about an item worth less than the floor", () => {
    // A microfibre cloth that has not moved in a month is not news.
    const c = stockCoverOf(
      input({ ratePerDay: 0, stockValueFils: STOCK_VALUE_FLOOR_FILS - 1 }),
    );
    expect(c.status).toBe("moving");
    expect(c.excessValueFils).toBe(0);
  });

  it("leaves zero and negative stock to the alerts that own it", () => {
    expect(stockCoverOf(input({ stockBaseQty: 0 })).status).toBe("moving");
    expect(
      stockCoverOf(input({ stockBaseQty: -50, ratePerDay: 0 })).status,
    ).toBe("moving");
  });

  it("never prices the excess above the stock it came from", () => {
    // A rate so small the excess is all but the whole quantity.
    const c = stockCoverOf(
      input({ ratePerDay: 0.0001, stockBaseQty: 660, stockValueFils: 7000 }),
    );
    expect(c.excessValueFils).toBeLessThanOrEqual(7000);
    expect(c.excessValueFils).toBeGreaterThan(6900);
  });

  it("matches the live numbers for the biggest item on the shelf", () => {
    // WhiteChoclate Powder on 2026-12-06: 44,800 base units worth 307.994 BHD
    // against 2,655.6 used in thirty days. 506 days of cover.
    const c = stockCoverOf({
      ratePerDay: 2655.6 / 30,
      stockBaseQty: 44800,
      stockValueFils: 307994,
      leadTimeDays: 0,
      safetyDays: 0,
    });
    expect(c.status).toBe("overstocked");
    expect(Math.round(c.coverDays!)).toBe(506);
    expect(c.excessValueFils).toBe(253223);
  });
});

describe("tiedUpStockOf", () => {
  const line = (
    name: string,
    over: Partial<TiedUpLine<string>>,
  ): TiedUpLine<string> => ({
    item: name,
    recipeCount: 1,
    stockValueFils: 0,
    status: "moving",
    coverDays: null,
    targetCoverDays: 90,
    excessBaseQty: 0,
    excessValueFils: 0,
    ...over,
  });

  it("ranks overstock by the money above target and idle stock by its value", () => {
    const t = tiedUpStockOf([
      line("cups", {
        status: "overstocked",
        stockValueFils: 75924,
        excessValueFils: 27007,
      }),
      line("powder", {
        status: "overstocked",
        stockValueFils: 307994,
        excessValueFils: 253223,
      }),
      line("lids", {
        status: "not_moving",
        stockValueFils: 15315,
        excessValueFils: 15315,
      }),
      line("box", {
        status: "not_moving",
        stockValueFils: 24000,
        excessValueFils: 24000,
      }),
      line("milk", { stockValueFils: 7956 }),
    ]);

    expect(t.overstocked.map((l) => l.item)).toEqual(["powder", "cups"]);
    expect(t.notMoving.map((l) => l.item)).toEqual(["box", "lids"]);
    // The moving item is in neither list and in neither total.
    expect(t.tiedUpFils).toBe(75924 + 307994 + 15315 + 24000);
    expect(t.excessFils).toBe(27007 + 253223 + 15315 + 24000);
  });

  it("totals nothing when every item is inside its target", () => {
    const t = tiedUpStockOf([line("a", { stockValueFils: 9000 })]);
    expect(t.overstocked).toHaveLength(0);
    expect(t.notMoving).toHaveLength(0);
    expect(t.tiedUpFils).toBe(0);
    expect(t.excessFils).toBe(0);
  });
});

describe("idleStockOf", () => {
  const item = (id: string, qty: number, value: number) => ({
    id,
    stockBaseQty: qty,
    stockValueFils: value,
  });

  it("picks stock with no consumption behind it and prices the lot", () => {
    const r = idleStockOf(
      [
        item("box", 8, 24000),
        item("lid", 1021, 15315),
        item("milk", 5000, 7956), // consumed
        item("cloth", 1, 236), // under the floor
        item("gone", 0, 50000), // nothing on the shelf
      ],
      new Set(["milk"]),
    );
    expect(r.items.map((i) => i.id)).toEqual(["box", "lid"]);
    expect(r.valueFils).toBe(39315);
  });

  it("is empty when everything moved", () => {
    const r = idleStockOf([item("a", 10, 90000)], new Set(["a"]));
    expect(r.items).toHaveLength(0);
    expect(r.valueFils).toBe(0);
  });

  it("matches the live four, which are the whole not-moving list today", () => {
    // 2026-12-06: summer box, 12oz Black Lid, 8oz Flat Lids, Paper Roll.
    const r = idleStockOf(
      [
        item("summer-box", 8, 24000),
        item("12oz-black-lid", 1021, 15315),
        item("8oz-flat-lids", 1757, 9315),
        item("paper-roll", 25, 9250),
        item("dettol", 1, 1860),
        item("garbage-bag", 1, 900),
      ],
      new Set(),
    );
    expect(r.items).toHaveLength(4);
    expect(r.valueFils).toBe(57880);
  });
});
