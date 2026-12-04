import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  computeClosingFigures,
  getExpectedDrawer,
  submitDailyClosing,
} from "./daily-closing";
import type { DailyClosingUpdateInput } from "@/lib/validators/closing";

const OWNER = "owner-1";
const DATE = "2026-09-26";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

function figures(
  over: Partial<DailyClosingUpdateInput> = {},
): DailyClosingUpdateInput {
  return {
    discountBhd: 0,
    cashSalesBhd: 0,
    cashOrders: 0,
    cardSalesBhd: 0,
    cardOrders: 0,
    benefitpaySalesBhd: 0,
    benefitpayOrders: 0,
    deliveryLines: [],
    ...over,
  };
}

const movement = (over: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  direction: "out",
  reason: "x",
  amount_fils: 0,
  method: "Cash",
  occurred_on: DATE,
  affects_pl: false,
  account: "register",
  source_type: null,
  source_id: null,
  created_by: OWNER,
  ...over,
});

describe("the expected drawer figure reads the whole ledger", () => {
  it("counts a cash expense the old calculation could not see", async () => {
    // 2026-09-26: a 99.500 BHD electricity bill left the till. The previous
    // calculation read only register_cash_outs and cash purchases, so the
    // expected drawer figure did not move and the shortage looked like the
    // worker's.
    const f = makeFakeDb({
      cash_movements: [
        movement({ direction: "in", amount_fils: 55856, occurred_on: "2026-09-25" }),
        movement({ amount_fils: 99500, source_type: "expense", source_id: "e-1" }),
      ],
      purchases: [],
      register_cash_outs: [],
    });

    const drawer = await getExpectedDrawer(db(f), DATE, 0);

    expect(drawer.openingFils).toBe(55856);
    expect(drawer.ledgerOutFils).toBe(99500);
    // The till really was short, and really did go negative.
    expect(drawer.expectedFils).toBe(-43644);
  });

  it("takes off a cash purchase still waiting for approval", async () => {
    // The cash has gone from the drawer; the ledger will not show it until the
    // owner approves. Expected must describe the drawer, not the books.
    const f = makeFakeDb({
      cash_movements: [
        movement({ direction: "in", amount_fils: 50000, occurred_on: "2026-09-25" }),
      ],
      purchases: [
        {
          id: "p-1",
          purchased_on: DATE,
          status: "needs_review",
          is_paid: true,
          paid_method: "cash",
          total_fils: 12000,
        },
      ],
      register_cash_outs: [],
    });

    const drawer = await getExpectedDrawer(db(f), DATE, 0);

    expect(drawer.unpostedOutFils).toBe(12000);
    expect(drawer.expectedFils).toBe(38000);
  });

  it("gives the same answer before and after the closing posts its sales", async () => {
    const seed = () => ({
      cash_movements: [
        movement({ direction: "in", amount_fils: 50000, occurred_on: "2026-09-25" }),
      ],
      purchases: [],
      register_cash_outs: [],
    });

    const before = makeFakeDb(seed());
    const posted = makeFakeDb(seed());
    posted.tables.cash_movements.push(
      movement({
        direction: "in",
        amount_fils: 20000,
        source_type: "daily_closing",
        source_id: "closing-1",
      }),
    );

    const a = await getExpectedDrawer(db(before), DATE, 20000, "closing-1");
    const b = await getExpectedDrawer(db(posted), DATE, 20000, "closing-1");

    expect(a.expectedFils).toBe(70000);
    expect(b.expectedFils).toBe(70000);
  });
});

describe("a drawer that was not counted", () => {
  it("stores no count and no variance", async () => {
    const f = makeFakeDb({
      daily_closings: [],
      daily_closing_delivery_lines: [],
      cash_movements: [],
      purchases: [],
      register_cash_outs: [],
    });

    await submitDailyClosing(
      db(f),
      { reportDate: DATE, ...figures({ cashSalesBhd: 20 }) },
      OWNER,
      20000,
    );

    const row = f.tables.daily_closings[0];
    expect(row.cash_counted_fils).toBeNull();
    // No count, no variance. Storing 0 here is what produced +1,246.133 BHD of
    // phantom variance across 31 days.
    expect(row.cash_variance_fils).toBeNull();
    // The day still closed, with its revenue intact.
    expect(row.cash_sales_fils).toBe(20000);
  });

  it("keeps a genuine zero count as zero, with its own variance", async () => {
    const f = makeFakeDb({
      daily_closings: [],
      daily_closing_delivery_lines: [],
      cash_movements: [],
      purchases: [],
      register_cash_outs: [],
    });

    await submitDailyClosing(
      db(f),
      {
        reportDate: DATE,
        ...figures({ cashSalesBhd: 0, cashCountedBhd: 0 }),
      },
      OWNER,
      0,
    );

    const row = f.tables.daily_closings[0];
    // Counted, and empty. A real answer on a day with no cash trading — not to
    // be confused with the row above.
    expect(row.cash_counted_fils).toBe(0);
    expect(row.cash_variance_fils).toBe(0);
  });

  it("reports a real shortage when an empty till was expected to hold cash", async () => {
    const f = makeFakeDb({
      daily_closings: [],
      daily_closing_delivery_lines: [],
      cash_movements: [],
      purchases: [],
      register_cash_outs: [],
    });

    await submitDailyClosing(
      db(f),
      { reportDate: DATE, ...figures({ cashSalesBhd: 40, cashCountedBhd: 0 }) },
      OWNER,
      40000,
    );

    expect(f.tables.daily_closings[0].cash_variance_fils).toBe(-40000);
  });
});

describe("computeClosingFigures and the count", () => {
  it("passes a missing count through as null, not zero", () => {
    expect(computeClosingFigures(figures()).cashCountedFils).toBeNull();
    expect(
      computeClosingFigures(figures({ cashCountedBhd: null })).cashCountedFils,
    ).toBeNull();
  });

  it("converts a count, including zero, to fils", () => {
    expect(
      computeClosingFigures(figures({ cashCountedBhd: 12.3 })).cashCountedFils,
    ).toBe(12300);
    expect(
      computeClosingFigures(figures({ cashCountedBhd: 0 })).cashCountedFils,
    ).toBe(0);
  });
});
