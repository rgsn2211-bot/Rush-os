import { describe, it, expect } from "vitest";
import {
  apportionCogs,
  eventKey,
  replayCosts,
  reverseToOpening,
  sortEvents,
  receiptDateOf,
  type RecostEvent,
  type RecostRow,
} from "./recost";

const OPTS = { seedFallbackFils: 10, defaultCostFils: 10 };

function row(over: Partial<RecostRow> & { id: string }): RecostRow {
  return { qtyBase: 0, cogsFils: 0, reclassifiedFromId: null, ...over };
}

function receipt(
  date: string,
  sourceId: string,
  baseQty: number,
  valueFils: number,
): RecostEvent {
  return { kind: "receipt", date, sourceId, baseQty, valueFils };
}

function consumption(
  kind: "pos_import" | "waste" | "count",
  date: string,
  sourceId: string,
  rows: RecostRow[],
): RecostEvent {
  return { kind, date, sourceId, rows };
}

/**
 * Apply a replay's corrected costs back onto the events, as the service does,
 * so a second run can be fed its own output.
 */
function applied(events: RecostEvent[], cogsByRowId: Map<string, number>) {
  return events.map((e) =>
    e.kind === "receipt"
      ? e
      : {
          ...e,
          rows: e.rows.map((r) => ({
            ...r,
            cogsFils: cogsByRowId.get(r.id) ?? r.cogsFils,
          })),
        },
  );
}

describe("the reported bug: a delivery approved a week late", () => {
  it("re-prices the sales that happened in the gap", () => {
    // Day 1: 100 pc land at 10 fils each. Day 2: 150 pc sell — 50 more than the
    // system thinks exist, so the shortfall was costed at the stale fallback.
    // The delivery that actually covered them is only entered on day 3, dated
    // back to day 2.
    const posRows = [row({ id: "u1", qtyBase: 150, cogsFils: 1500 })];
    const events: RecostEvent[] = [
      receipt("2026-08-01", "p1", 100, 1000),
      consumption("pos_import", "2026-08-02", "i1", posRows),
      receipt("2026-08-02", "p2", 100, 1200),
    ];

    // Live (broken) end state: 100 − 150 + 100 = 50 qty.
    const current = { baseQty: 50, valueFils: 1000 - 1500 + 1200 };
    const opening = reverseToOpening(current, events);
    expect(opening).toEqual({ baseQty: 0, valueFils: 0 });

    const { cogsByRowId, finalState } = replayCosts(opening, events, OPTS);

    // Both receipts now precede the sale: 200 pc worth 2200 fils, so the
    // average is 11 fils and 150 pc cost 1650 — not the 1500 originally booked.
    expect(cogsByRowId.get("u1")).toBe(1650);
    // Quantity is untouched; only the value moved.
    expect(finalState.baseQty).toBe(50);
    expect(finalState.valueFils).toBe(2200 - 1650);
  });

  it("leaves an on-time delivery alone", () => {
    const events: RecostEvent[] = [
      receipt("2026-08-01", "p1", 100, 1000),
      consumption("pos_import", "2026-08-02", "i1", [
        row({ id: "u1", qtyBase: 40, cogsFils: 400 }),
      ]),
    ];
    const current = { baseQty: 60, valueFils: 600 };
    const { cogsByRowId, finalState } = replayCosts(
      reverseToOpening(current, events),
      events,
      OPTS,
    );

    expect(cogsByRowId.get("u1")).toBe(400);
    expect(finalState).toEqual(current);
  });
});

describe("event ordering", () => {
  it("is a pure function of stored data, not input order", () => {
    const events: RecostEvent[] = [
      receipt("2026-08-01", "p1", 100, 1000),
      consumption("pos_import", "2026-08-01", "i1", [
        row({ id: "u1", qtyBase: 10, cogsFils: 100 }),
      ]),
      consumption("waste", "2026-08-01", "w1", [
        row({ id: "u2", qtyBase: 5, cogsFils: 50 }),
      ]),
    ];

    const forward = sortEvents(events).map((e) => e.sourceId);
    const shuffled = sortEvents([...events].reverse()).map((e) => e.sourceId);

    expect(forward).toEqual(["p1", "i1", "w1"]);
    expect(shuffled).toEqual(forward);
  });

  it("puts a count last on its date, so it measures what is left after sales", () => {
    // 100 on hand; 30 sell; the count then finds 60 — a shrinkage of 10, not 40.
    const events: RecostEvent[] = [
      receipt("2026-08-01", "p1", 100, 1000),
      consumption("count", "2026-08-02", "c1", [
        row({ id: "u2", qtyBase: 10, cogsFils: 100 }),
      ]),
      consumption("pos_import", "2026-08-02", "i1", [
        row({ id: "u1", qtyBase: 30, cogsFils: 300 }),
      ]),
    ];

    const { cogsByRowId, finalState } = replayCosts(
      { baseQty: 0, valueFils: 0 },
      events,
      OPTS,
    );

    expect(cogsByRowId.get("u1")).toBe(300); // 30 @ 10
    expect(cogsByRowId.get("u2")).toBe(100); // 70 on hand, counted 60
    expect(finalState).toEqual({ baseQty: 60, valueFils: 600 });
  });
});

describe("counts", () => {
  it("re-prices the variance at the corrected average, keeping the quantity", () => {
    // The delivery is backdated in, so the count's shrinkage must be valued at
    // the blended 11 fils rather than the original 10.
    const countRows = [row({ id: "u1", qtyBase: 10, cogsFils: 100 })];
    const events: RecostEvent[] = [
      receipt("2026-08-01", "p1", 100, 1000),
      receipt("2026-08-01", "p2", 100, 1200),
      consumption("count", "2026-08-02", "c1", countRows),
    ];

    const { cogsByRowId, finalState } = replayCosts(
      { baseQty: 0, valueFils: 0 },
      events,
      OPTS,
    );

    expect(cogsByRowId.get("u1")).toBe(110); // 10 pc @ 11 fils
    expect(finalState).toEqual({ baseQty: 190, valueFils: 2090 });
  });

  it("never values found stock at a negative rate", () => {
    // Stock ran deeply negative and the shortfall was costed well above what
    // the goods actually turned out to cost, leaving qty > 0 with value < 0 —
    // an average of −89 fils. Revaluing at that rate would price the shelf as a
    // liability. The rate is clamped at zero instead.
    const events: RecostEvent[] = [
      consumption("pos_import", "2026-08-01", "i1", [
        row({ id: "u0", qtyBase: 100, cogsFils: 500 }),
      ]),
      receipt("2026-08-02", "p1", 110, 110),
      consumption("count", "2026-08-03", "c1", [
        row({ id: "u1", qtyBase: 4, cogsFils: 40 }),
      ]),
    ];

    const { finalState } = replayCosts(
      { baseQty: 0, valueFils: 0 },
      events,
      OPTS,
    );

    // 110 received − 100 consumed − 4 short = 6 on hand, and never worth less
    // than nothing.
    expect(finalState.baseQty).toBe(6);
    expect(finalState.valueFils).toBeGreaterThanOrEqual(0);
  });
});

describe("reclassification splits", () => {
  it("keeps the pair summing exactly, with the parent holding the remainder", () => {
    // 3 of a 7-unit waste were reclassified as "used". The split must survive
    // re-costing and still add up.
    const rows = [
      row({ id: "a-parent", qtyBase: 4, cogsFils: 40 }),
      row({ id: "b-child", qtyBase: 3, cogsFils: 30, reclassifiedFromId: "a-parent" }),
    ];

    const split = apportionCogs(rows, 101);

    expect(split.get("b-child")).toBe(Math.round((101 * 3) / 7)); // 43
    expect(split.get("a-parent")).toBe(101 - 43); // parent absorbs the remainder
    expect(split.get("a-parent")! + split.get("b-child")!).toBe(101);
  });

  it("handles an overage pair (negative cost) the same way", () => {
    const rows = [
      row({ id: "a-parent", qtyBase: -4, cogsFils: -40 }),
      row({ id: "b-child", qtyBase: -3, cogsFils: -30, reclassifiedFromId: "a-parent" }),
    ];

    const split = apportionCogs(rows, -101);

    expect(split.get("b-child")).toBe(Math.round((-101 * 3) / 7));
    expect(split.get("a-parent")! + split.get("b-child")!).toBe(-101);
  });

  it("gives an unsplit POS import's rows a deterministic remainder holder", () => {
    const rows = [
      row({ id: "r-b", qtyBase: 1 }),
      row({ id: "r-a", qtyBase: 1 }),
      row({ id: "r-c", qtyBase: 1 }),
    ];

    const first = apportionCogs(rows, 100);
    const second = apportionCogs([...rows].reverse(), 100);

    expect([...first.entries()].sort()).toEqual([...second.entries()].sort());
    expect(first.get("r-c")).toBe(100 - 33 - 33); // last by id holds the crumb
    expect([...first.values()].reduce((a, b) => a + b, 0)).toBe(100);
  });
});

describe("safety properties", () => {
  const mixed: RecostEvent[] = [
    receipt("2026-08-01", "p1", 100, 1000),
    consumption("pos_import", "2026-08-02", "i1", [
      row({ id: "u1", qtyBase: 130, cogsFils: 1300 }),
    ]),
    receipt("2026-08-03", "p2", 60, 900),
    consumption("waste", "2026-08-04", "w1", [
      row({ id: "u2", qtyBase: 7, cogsFils: 70 }),
    ]),
    consumption("count", "2026-08-05", "c1", [
      row({ id: "u3", qtyBase: 3, cogsFils: 30 }),
    ]),
  ];

  it("never changes quantity, only value", () => {
    const opening = { baseQty: 0, valueFils: 0 };
    const { finalState } = replayCosts(opening, mixed, OPTS);

    // 100 − 130 + 60 − 7 − 3
    expect(finalState.baseQty).toBe(20);
  });

  it("is idempotent — a second run over its own output changes nothing", () => {
    const opening = { baseQty: 0, valueFils: 0 };
    const first = replayCosts(opening, mixed, OPTS);

    const secondEvents = applied(mixed, first.cogsByRowId);
    const secondOpening = reverseToOpening(first.finalState, secondEvents);
    expect(secondOpening).toEqual(opening);

    const second = replayCosts(secondOpening, secondEvents, OPTS);

    expect([...second.cogsByRowId.entries()].sort()).toEqual(
      [...first.cogsByRowId.entries()].sort(),
    );
    expect(second.finalState).toEqual(first.finalState);
  });

  it("does not depend on the item's stored last_unit_cost_fils being rewritten", () => {
    const opening = { baseQty: 0, valueFils: 0 };
    const a = replayCosts(opening, mixed, OPTS);
    // A different seed only matters while no positive average exists yet.
    const b = replayCosts(opening, mixed, { ...OPTS, seedFallbackFils: 999 });

    expect(b.cogsByRowId.get("u1")).toBe(a.cogsByRowId.get("u1"));
  });

  it("reconstructs the opening state exactly from the current one", () => {
    const current = { baseQty: 20, valueFils: 1234 };
    const opening = reverseToOpening(current, mixed);
    // Reversing then re-applying the recorded deltas is the identity.
    const reapplied = mixed.reduce(
      (s, e) =>
        e.kind === "receipt"
          ? { baseQty: s.baseQty + e.baseQty, valueFils: s.valueFils + e.valueFils }
          : {
              baseQty: s.baseQty - e.rows.reduce((n, r) => n + r.qtyBase, 0),
              valueFils: s.valueFils - e.rows.reduce((n, r) => n + r.cogsFils, 0),
            },
      opening,
    );

    expect(reapplied).toEqual(current);
  });

  it("does nothing when there are no events", () => {
    const opening = { baseQty: 5, valueFils: 50 };
    const { cogsByRowId, finalState } = replayCosts(opening, [], OPTS);

    expect(cogsByRowId.size).toBe(0);
    expect(finalState).toEqual(opening);
  });
});

describe("receiptDateOf", () => {
  it("prefers the owner-set delivery date", () => {
    expect(
      receiptDateOf({
        effectiveOn: "2026-08-01",
        receivedOn: "2026-08-08",
        purchasedOn: "2026-07-30",
      }),
    ).toBe("2026-08-01");
  });

  it("falls back for rows that predate the column", () => {
    expect(
      receiptDateOf({
        effectiveOn: null,
        receivedOn: "2026-08-08",
        purchasedOn: "2026-07-30",
      }),
    ).toBe("2026-08-08");
    expect(
      receiptDateOf({
        effectiveOn: null,
        receivedOn: null,
        purchasedOn: "2026-07-30",
      }),
    ).toBe("2026-07-30");
  });
});

describe("eventKey", () => {
  it("distinguishes sources that share an id", () => {
    expect(eventKey("waste", "x")).not.toBe(eventKey("count", "x"));
  });
});
