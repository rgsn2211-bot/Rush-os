/**
 * Ordering a delivery against a count that shares its date.
 *
 * A movement carries a business date and, until migration 20260820, no time —
 * so a delivery dated 2026-12-04 and a count dated 2026-12-04 could not be put
 * in order, and the only way to settle it was to ask the owner at approval
 * time. On the real 4 December count that question was worth 26,545 fils across
 * three lines, and it was being asked weeks after the fact.
 *
 * `resolveSameDayOrder` answers it from three sources, in strict order:
 *
 *   1. a decision the owner SAVED for this (count, delivery) pair;
 *   2. the two recorded timestamps, when both exist;
 *   3. the documented default — the goods were on the shelf when counted.
 *
 * The third is what the system has always done, so a historical record with no
 * timestamp and no saved answer must come out of this function behaving exactly
 * as it did before the function existed. That is the case this file guards most
 * carefully: it is the difference between shipping inert and silently
 * restating five months of history.
 */

import { describe, expect, it } from "vitest";
import {
  arrivedAfterIds,
  resolveSameDayOrder,
  type SameDayResolution,
} from "./stock-position";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

/** The count was taken at 20:30 Bahrain on 4 December — after close. */
const COUNT_AT = "2026-12-04T17:30:00.000Z";

const noTimes = new Map<string, string | null>();
const noSaved = new Map<string, boolean>();

function byId(res: readonly SameDayResolution[], id: string) {
  const found = res.find((r) => r.purchaseId === id);
  if (!found) throw new Error(`no resolution for ${id}`);
  return found;
}

describe("nothing recorded — the behaviour that must not change", () => {
  it("falls back to the documented default: on the shelf when counted", () => {
    const res = resolveSameDayOrder([P1], null, noTimes, noSaved);

    expect(byId(res, P1).arrivedAfter).toBe(false);
    expect(byId(res, P1).source).toBe("default");
    // The whole point: nothing is unwound, so the count books what it always
    // would have booked.
    expect(arrivedAfterIds(res)).toEqual([]);
  });

  it("still defaults when the count has a time but the delivery does not", () => {
    const res = resolveSameDayOrder([P1], COUNT_AT, noTimes, noSaved);

    expect(byId(res, P1).source).toBe("default");
    expect(byId(res, P1).arrivedAfter).toBe(false);
  });

  it("still defaults when the delivery has a time but the count does not", () => {
    const times = new Map([[P1, "2026-12-04T06:00:00.000Z"]]);
    const res = resolveSameDayOrder([P1], null, times, noSaved);

    expect(byId(res, P1).source).toBe("default");
    expect(byId(res, P1).arrivedAfter).toBe(false);
  });

  it("treats an explicit null time as not recorded, not as midnight", () => {
    const times = new Map<string, string | null>([[P1, null]]);
    const res = resolveSameDayOrder([P1], COUNT_AT, times, noSaved);

    expect(byId(res, P1).source).toBe("default");
  });
});

describe("both times recorded — the question answers itself", () => {
  it("a delivery after the count is left out of the count's shelf", () => {
    const times = new Map([[P1, "2026-12-04T19:00:00.000Z"]]); // 22:00 Bahrain
    const res = resolveSameDayOrder([P1], COUNT_AT, times, noSaved);

    expect(byId(res, P1).arrivedAfter).toBe(true);
    expect(byId(res, P1).source).toBe("derived");
    expect(arrivedAfterIds(res)).toEqual([P1]);
  });

  it("a delivery before the count was on the shelf that was counted", () => {
    const times = new Map([[P1, "2026-12-04T06:00:00.000Z"]]); // 09:00 Bahrain
    const res = resolveSameDayOrder([P1], COUNT_AT, times, noSaved);

    expect(byId(res, P1).arrivedAfter).toBe(false);
    expect(byId(res, P1).source).toBe("derived");
  });

  it("resolves two deliveries on the same day independently", () => {
    const times = new Map([
      [P1, "2026-12-04T06:00:00.000Z"], // morning, before the count
      [P2, "2026-12-04T19:00:00.000Z"], // evening, after it
    ]);
    const res = resolveSameDayOrder([P1, P2], COUNT_AT, times, noSaved);

    expect(byId(res, P1).arrivedAfter).toBe(false);
    expect(byId(res, P2).arrivedAfter).toBe(true);
    expect(arrivedAfterIds(res)).toEqual([P2]);
  });

  it("counts a delivery recorded at the same instant as already on the shelf", () => {
    // A tie is not evidence it arrived after. The default stands, and it is
    // reported as derived because both facts were present and compared.
    const times = new Map([[P1, COUNT_AT]]);
    const res = resolveSameDayOrder([P1], COUNT_AT, times, noSaved);

    expect(byId(res, P1).arrivedAfter).toBe(false);
    expect(byId(res, P1).source).toBe("derived");
  });

  it("compares instants, not wall-clock strings", () => {
    // Same moment, two zone offsets. A string compare would call the second
    // one later; it is the same instant, so it must tie.
    const times = new Map([[P1, "2026-12-04T20:30:00+03:00"]]);
    const res = resolveSameDayOrder([P1], COUNT_AT, times, noSaved);

    expect(byId(res, P1).arrivedAfter).toBe(false);
    expect(byId(res, P1).source).toBe("derived");
  });
});

describe("a saved decision wins, and is why the owner is asked only once", () => {
  it("overrides the default for a record with no timestamps at all", () => {
    // The 4 December case: no times will ever exist, so the owner's answer is
    // the only thing that can settle it — and it has to survive a re-run.
    const saved = new Map([[P1, true]]);
    const res = resolveSameDayOrder([P1], null, noTimes, saved);

    expect(byId(res, P1).arrivedAfter).toBe(true);
    expect(byId(res, P1).source).toBe("saved");
  });

  it("overrides the timestamps when the owner contradicts them", () => {
    // The recorded time says before; the owner says after. A person who was
    // there beats a clock that may have been set from the submit button.
    const times = new Map([[P1, "2026-12-04T06:00:00.000Z"]]);
    const saved = new Map([[P1, true]]);
    const res = resolveSameDayOrder([P1], COUNT_AT, times, saved);

    expect(byId(res, P1).arrivedAfter).toBe(true);
    expect(byId(res, P1).source).toBe("saved");
  });

  it("records 'the owner confirmed the default' distinguishably", () => {
    // Saved false is not the same fact as nothing saved: one means the owner
    // looked and said before, the other means nobody has been asked.
    const times = new Map([[P1, "2026-12-04T19:00:00.000Z"]]);
    const saved = new Map([[P1, false]]);
    const res = resolveSameDayOrder([P1], COUNT_AT, times, saved);

    expect(byId(res, P1).arrivedAfter).toBe(false);
    expect(byId(res, P1).source).toBe("saved");
  });

  it("applies per pair, so one saved answer does not speak for the other", () => {
    const times = new Map([[P2, "2026-12-04T19:00:00.000Z"]]);
    const saved = new Map([[P1, true]]);
    const res = resolveSameDayOrder([P1, P2], COUNT_AT, times, saved);

    expect(byId(res, P1).source).toBe("saved");
    expect(byId(res, P2).source).toBe("derived");
    expect(arrivedAfterIds(res).sort()).toEqual([P1, P2].sort());
  });
});

describe("shape", () => {
  it("returns one resolution per same-day delivery and nothing else", () => {
    const saved = new Map([["unrelated-purchase", true]]);
    const res = resolveSameDayOrder([P1], COUNT_AT, noTimes, saved);

    expect(res).toHaveLength(1);
    expect(res[0].purchaseId).toBe(P1);
  });

  it("is empty when no delivery shares the count's date", () => {
    expect(resolveSameDayOrder([], COUNT_AT, noTimes, noSaved)).toEqual([]);
    expect(arrivedAfterIds([])).toEqual([]);
  });

  it("is deterministic in the order it reports", () => {
    const a = resolveSameDayOrder([P1, P2], COUNT_AT, noTimes, noSaved);
    const b = resolveSameDayOrder([P1, P2], COUNT_AT, noTimes, noSaved);
    expect(a.map((r) => r.purchaseId)).toEqual(b.map((r) => r.purchaseId));
  });
});
