import { describe, it, expect } from "vitest";
import type { Payable } from "@/types/money";
import { bucketOf, daysOverdue, ageingOf, DUE_SOON_DAYS } from "./payables";

const ASOF = "2026-12-05";

function payable(over: Partial<Payable> = {}): Payable {
  return {
    kind: "expense",
    id: `p-${Math.random().toString(36).slice(2)}`,
    label: "Electricity",
    totalFils: 10000,
    recognisedOn: "2026-11-01",
    dueOn: "2026-12-10",
    method: "Bank transfer",
    // The ageing arithmetic does not read this and must not start to: a bill
    // whose cost is still an estimate is just as overdue as one that is not.
    costConfirmed: true,
    ...over,
  };
}

describe("bucketOf", () => {
  it("calls a bill due before today overdue", () => {
    expect(bucketOf(payable({ dueOn: "2026-12-04" }), ASOF)).toBe("overdue");
  });

  it("does not call a bill due today overdue", () => {
    // It is owed today, not late today. Calling it late would put every bill
    // into the red on the morning it falls due.
    expect(bucketOf(payable({ dueOn: ASOF }), ASOF)).toBe("due_soon");
  });

  it("puts the last day of the window inside it, and the next day outside", () => {
    // 2026-12-05 + 7 inclusive days ends on 2026-12-11.
    expect(bucketOf(payable({ dueOn: "2026-12-11" }), ASOF)).toBe("due_soon");
    expect(bucketOf(payable({ dueOn: "2026-12-12" }), ASOF)).toBe("later");
  });

  it("keeps a bill with no due date rather than guessing one", () => {
    // Most purchases in the live data have no due date. Dropping them would
    // hide real liabilities; inventing a date would make them sort as though
    // something were known about when they are wanted.
    expect(bucketOf(payable({ dueOn: null }), ASOF)).toBe("undated");
  });
});

describe("daysOverdue", () => {
  it("counts whole days past the due date", () => {
    expect(daysOverdue(payable({ dueOn: "2026-12-01" }), ASOF)).toBe(4);
  });

  it("is zero on the due date and before it", () => {
    expect(daysOverdue(payable({ dueOn: ASOF }), ASOF)).toBe(0);
    expect(daysOverdue(payable({ dueOn: "2026-12-31" }), ASOF)).toBe(0);
  });

  it("is zero, not a made-up number, with no due date", () => {
    expect(daysOverdue(payable({ dueOn: null }), ASOF)).toBe(0);
  });
});

describe("ageingOf", () => {
  it("groups every payable exactly once and totals each group", () => {
    const rows = [
      payable({ dueOn: "2026-11-01", totalFils: 5000 }),
      payable({ dueOn: "2026-12-02", totalFils: 3000 }),
      payable({ dueOn: "2026-12-08", totalFils: 7000 }),
      payable({ dueOn: "2027-01-15", totalFils: 1000 }),
      payable({ dueOn: null, totalFils: 2000 }),
    ];
    const a = ageingOf(rows, ASOF);

    expect(a.overdueFils).toBe(8000);
    expect(a.dueSoonFils).toBe(7000);
    expect(a.laterFils).toBe(1000);
    expect(a.undatedFils).toBe(2000);
    // Nothing is counted twice and nothing is lost: the groups partition the
    // input, which is what makes the four tiles add up to what is owed.
    expect(a.overdueFils + a.dueSoonFils + a.laterFils + a.undatedFils).toBe(
      a.totalFils,
    );
    expect(a.totalFils).toBe(18000);
    expect(
      a.overdue.length + a.dueSoon.length + a.later.length + a.undated.length,
    ).toBe(rows.length);
  });

  it("puts the latest bill first inside the overdue group", () => {
    const a = ageingOf(
      [
        payable({ dueOn: "2026-12-01", label: "recent" }),
        payable({ dueOn: "2026-09-15", label: "ancient" }),
      ],
      ASOF,
    );
    expect(a.overdue.map((p) => p.label)).toEqual(["ancient", "recent"]);
  });

  it("orders undated payables by when the cost was recognised", () => {
    // There is no due date to sort on, so the oldest recognised cost leads:
    // that is the one most likely to have been forgotten.
    const a = ageingOf(
      [
        payable({ dueOn: null, recognisedOn: "2026-11-20", label: "newer" }),
        payable({ dueOn: null, recognisedOn: "2026-08-01", label: "older" }),
      ],
      ASOF,
    );
    expect(a.undated.map((p) => p.label)).toEqual(["older", "newer"]);
  });

  it("answers with empty groups rather than nothing when all is paid", () => {
    const a = ageingOf([], ASOF);
    expect(a.totalFils).toBe(0);
    expect(a.overdue).toEqual([]);
    expect(a.asOf).toBe(ASOF);
  });

  it("measures against the date given, not against today", () => {
    // The same bill is overdue on one date and not on another. Measuring
    // against "now" is what made a backdated balance check compare the past
    // against today's books (B2-6).
    const bill = payable({ dueOn: "2026-12-10" });
    expect(bucketOf(bill, "2026-12-05")).toBe("due_soon");
    expect(bucketOf(bill, "2026-12-11")).toBe("overdue");
    expect(bucketOf(bill, "2026-11-01")).toBe("later");
  });

  it("uses a one-week window", () => {
    expect(DUE_SOON_DAYS).toBe(7);
  });
});
