import { describe, it, expect, vi, afterEach } from "vitest";
import {
  todayInBahrain,
  bahrainDayRange,
  bahrainPeriodRange,
  monthBoundsOf,
  resolvePeriod,
} from "./dates";

describe("todayInBahrain", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a YYYY-MM-DD string", () => {
    expect(todayInBahrain()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("uses the Bahrain (UTC+3) calendar date, not UTC", () => {
    // 2026-07-02 01:30 UTC is still 2026-07-01 in UTC, but Bahrain (UTC+3)
    // has already rolled over to 2026-07-02 04:30. This is the after-midnight
    // window that broke the closing upload.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T01:30:00Z"));
    expect(todayInBahrain()).toBe("2026-07-02");
  });

  it("does not roll forward too early in the Bahrain evening", () => {
    // 2026-07-02 20:00 UTC is 2026-07-02 23:00 in Bahrain — still the 2nd.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T20:00:00Z"));
    expect(todayInBahrain()).toBe("2026-07-02");
  });
});

describe("bahrainDayRange", () => {
  it("opens the window at midnight Bahrain, not midnight UTC", () => {
    // The bug this fixes: a naive "2026-12-05T00:00:00" is read by Postgres in
    // the session zone (UTC), so the day was being asked as 03:00 Bahrain to
    // 02:59 the next morning. Anything logged just after midnight fell out.
    const range = bahrainDayRange("2026-12-05");
    expect(range.startInclusive).toBe("2026-12-05T00:00:00+03:00");
    expect(new Date(range.startInclusive).toISOString()).toBe(
      "2026-12-04T21:00:00.000Z",
    );
  });

  it("closes the window at the next midnight, exclusive", () => {
    const range = bahrainDayRange("2026-12-05");
    expect(range.endExclusive).toBe("2026-12-06T00:00:00+03:00");
  });

  it("includes a giveaway logged at 00:30 Bahrain on its own day", () => {
    // 2026-12-05 00:30 Bahrain is 2026-12-04 21:30 UTC — the three hours that
    // used to be misattributed to the previous day.
    const at = new Date("2026-12-04T21:30:00Z");
    const range = bahrainDayRange("2026-12-05");
    expect(at >= new Date(range.startInclusive)).toBe(true);
    expect(at < new Date(range.endExclusive)).toBe(true);
    // ...and it is NOT inside the 4th.
    const prev = bahrainDayRange("2026-12-04");
    expect(at < new Date(prev.endExclusive)).toBe(false);
  });

  it("excludes 23:30 UTC, which is already the next Bahrain day", () => {
    const at = new Date("2026-12-05T23:30:00Z"); // 2026-12-06 02:30 Bahrain
    const range = bahrainDayRange("2026-12-05");
    expect(at < new Date(range.endExclusive)).toBe(false);
    expect(at >= new Date(bahrainDayRange("2026-12-06").startInclusive)).toBe(
      true,
    );
  });

  it("crosses a month end", () => {
    const range = bahrainDayRange("2026-11-30");
    expect(range.endExclusive).toBe("2026-12-01T00:00:00+03:00");
  });

  it("crosses a year end", () => {
    const range = bahrainDayRange("2026-12-31");
    expect(range.endExclusive).toBe("2027-01-01T00:00:00+03:00");
  });

  it("leaves no gap or overlap between consecutive days", () => {
    expect(bahrainDayRange("2026-12-05").endExclusive).toBe(
      bahrainDayRange("2026-12-06").startInclusive,
    );
  });
});

describe("bahrainPeriodRange", () => {
  it("spans a whole Bahrain month from a Period", () => {
    const range = bahrainPeriodRange(monthBoundsOf("2026-11-17"));
    expect(range.startInclusive).toBe("2026-11-01T00:00:00+03:00");
    // toExclusive is already 2026-12-01, so it becomes that day's first instant.
    expect(range.endExclusive).toBe("2026-12-01T00:00:00+03:00");
  });

  it("keeps an after-midnight entry on the last day inside the month", () => {
    // 2026-11-30 00:30 Bahrain = 2026-11-29 21:30 UTC. Under the old naive
    // comparison this November giveaway's cost landed in... November still,
    // but 2026-12-01 00:30 Bahrain (2026-11-30 21:30 UTC) landed in November
    // too, double-charging the month boundary. Check both edges.
    const nov = bahrainPeriodRange(monthBoundsOf("2026-11-17"));
    const lastDay = new Date("2026-11-29T21:30:00Z");
    const firstOfDec = new Date("2026-11-30T21:30:00Z");
    expect(lastDay < new Date(nov.endExclusive)).toBe(true);
    expect(firstOfDec < new Date(nov.endExclusive)).toBe(false);
    expect(
      firstOfDec >=
        new Date(bahrainPeriodRange(monthBoundsOf("2026-12-10")).startInclusive),
    ).toBe(true);
  });

  it("hands consecutive months a shared boundary instant", () => {
    expect(bahrainPeriodRange(monthBoundsOf("2026-11-17")).endExclusive).toBe(
      bahrainPeriodRange(monthBoundsOf("2026-12-17")).startInclusive,
    );
  });

  it("agrees with bahrainDayRange on a single-day period", () => {
    const period = resolvePeriod("2026-12-05", "2026-12-05");
    expect(bahrainPeriodRange(period)).toEqual(bahrainDayRange("2026-12-05"));
  });
});
