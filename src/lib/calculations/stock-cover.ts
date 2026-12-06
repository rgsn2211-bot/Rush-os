/**
 * Stock that is not moving, and stock there is too much of.
 *
 * Inventory Insights already answers one end of the question — what is about
 * to run out. This is the other end, and for a shop losing money it is the
 * more expensive one: on 2026-12-06 the live inventory held **710.177 BHD**
 * across fifteen items that will not be used in the window they were bought
 * for, of which **501.037 BHD** is more than the shop can use. One powder
 * accounts for 253.223 of it. That is cash on a shelf, and no page in Rush OS
 * showed it.
 *
 * ## Cover, not age
 *
 * There is no received-date on stock once it lands — `landStock` adds to a
 * weighted average, it does not keep lots — so "how old is this stock" cannot
 * be answered and is not attempted. What can be answered exactly is **how
 * long it will last at the rate it is going**:
 *
 * ```
 *   cover days = stock on hand / consumption per day
 *   target     = max(90, supplier lead time + safety days + 30)
 *   excess     = the value above target × rate, apportioned by quantity
 * ```
 *
 * The 90-day floor is the shop's own buying rhythm: a café that orders
 * monthly and holds a month of cover is fine, and three months of anything is
 * not. Where an item has a slow supplier or a deliberate buffer the target
 * rises with it, so a long lead time is never reported as overstock.
 *
 * ## What this is not
 *
 * **Not a shelf-life check.** Expiry has its own alerts, driven by the real
 * `expiry_date` on purchase lots. Milk at 60 days of cover is a spoilage
 * problem, not an overstock one, and conflating them would hide both.
 *
 * **Not a judgement that an item is dead.** An item can read as not moving
 * because nothing sold it, or because no recipe deducts it — of the four
 * items the live data flags, "summer box" is in no recipe at all and three
 * lids are each in exactly one, while the cups they close are in many. The
 * recipe count is reported beside each line so the owner can tell the two
 * apart; the code does not guess.
 */

/** Three months of cover is the point at which stock stops being stock. */
export const OVERSTOCK_COVER_DAYS = 90;

/**
 * Below this much money, a line is not worth the owner's attention.
 *
 * 5.000 BHD, and applied to **the money each line is about** — the excess for
 * an overstocked item, the whole value for one that is not moving. Applying
 * it to the stock value instead let through an item worth 37.030 BHD that was
 * over its target by 3.850: a true statement, and noise on a page whose point
 * is where the money is. On the live data the one rule drops a cloth, a
 * sponge and a bin bag from one list and two barely-over cups from the other.
 */
export const STOCK_VALUE_FLOOR_FILS = 5000;

/** Days of stock to hold beyond the lead time and the item's own buffer. */
const REORDER_CYCLE_DAYS = 30;

export type StockCoverStatus = "moving" | "overstocked" | "not_moving";

export interface StockCoverInput {
  /** Base units consumed per day over the trailing window. */
  ratePerDay: number;
  stockBaseQty: number;
  stockValueFils: number;
  /** Supplier lead time in days (0 when unknown). */
  leadTimeDays: number;
  /** The item's own safety buffer in days. */
  safetyDays: number;
}

export interface StockCover {
  status: StockCoverStatus;
  /** Days the stock on hand will last at the current rate. Null when idle. */
  coverDays: number | null;
  /** Cover the item is meant to hold. */
  targetCoverDays: number;
  /** Base units held above the target. */
  excessBaseQty: number;
  /** The value of those units, apportioned from the item's stock value. */
  excessValueFils: number;
}

export function stockCoverOf(input: StockCoverInput): StockCover {
  const { ratePerDay, stockBaseQty, stockValueFils, leadTimeDays, safetyDays } =
    input;

  const targetCoverDays = Math.max(
    OVERSTOCK_COVER_DAYS,
    leadTimeDays + safetyDays + REORDER_CYCLE_DAYS,
  );
  const idle: StockCover = {
    status: "moving",
    coverDays: ratePerDay > 0 ? stockBaseQty / ratePerDay : null,
    targetCoverDays,
    excessBaseQty: 0,
    excessValueFils: 0,
  };

  // Nothing on the shelf. An item at or below zero is the negative-stock
  // alert's business, not this one.
  if (stockBaseQty <= 0) return idle;

  if (ratePerDay <= 0) {
    if (stockValueFils < STOCK_VALUE_FLOOR_FILS) return idle;
    return {
      status: "not_moving",
      coverDays: null,
      targetCoverDays,
      excessBaseQty: stockBaseQty,
      excessValueFils: stockValueFils,
    };
  }

  const coverDays = stockBaseQty / ratePerDay;
  if (coverDays <= targetCoverDays) return idle;

  const excessBaseQty = stockBaseQty - targetCoverDays * ratePerDay;
  // Apportioned by quantity, then held inside the item's own stock value: the
  // excess is a slice of money already on the books, never a new figure.
  const excessValueFils = Math.min(
    stockValueFils,
    Math.max(0, Math.round((stockValueFils * excessBaseQty) / stockBaseQty)),
  );
  if (excessValueFils < STOCK_VALUE_FLOOR_FILS) return idle;

  return {
    status: "overstocked",
    coverDays,
    targetCoverDays,
    excessBaseQty,
    excessValueFils,
  };
}

export interface TiedUpLine<T> extends StockCover {
  item: T;
  /** Products whose recipe deducts this item. Reported, never interpreted. */
  recipeCount: number;
  stockValueFils: number;
}

export interface TiedUpStock<T> {
  /** Items holding more than they will use, biggest excess first. */
  overstocked: TiedUpLine<T>[];
  /** Items with stock and no consumption at all, biggest value first. */
  notMoving: TiedUpLine<T>[];
  /** Stock value across both lists. */
  tiedUpFils: number;
  /** The part of that value above what will be used. */
  excessFils: number;
}

export function tiedUpStockOf<T>(lines: TiedUpLine<T>[]): TiedUpStock<T> {
  const overstocked = lines
    .filter((l) => l.status === "overstocked")
    .sort((a, b) => b.excessValueFils - a.excessValueFils);
  const notMoving = lines
    .filter((l) => l.status === "not_moving")
    .sort((a, b) => b.stockValueFils - a.stockValueFils);

  const both = [...overstocked, ...notMoving];
  return {
    overstocked,
    notMoving,
    tiedUpFils: both.reduce((s, l) => s + l.stockValueFils, 0),
    excessFils: both.reduce((s, l) => s + l.excessValueFils, 0),
  };
}

export interface IdleStockItem {
  id: string;
  stockBaseQty: number;
  stockValueFils: number;
}

/**
 * Stock with no consumption at all behind it: the half of "money on the
 * shelf" that can be answered without a consumption rate, from nothing but
 * the set of items that had any.
 *
 * Kept apart from `stockCoverOf` because the owner's alerts page already
 * reads both of those things for other reasons, and a second read of the
 * usage ledger to answer a question the first read can answer is a second
 * chance for the two to disagree.
 */
export function idleStockOf<T extends IdleStockItem>(
  items: T[],
  consumedItemIds: ReadonlySet<string>,
): { items: T[]; valueFils: number } {
  const idle = items.filter(
    (i) =>
      i.stockBaseQty > 0 &&
      i.stockValueFils >= STOCK_VALUE_FLOOR_FILS &&
      !consumedItemIds.has(i.id),
  );
  return {
    items: idle,
    valueFils: idle.reduce((sum, i) => sum + i.stockValueFils, 0),
  };
}
