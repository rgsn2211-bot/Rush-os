/**
 * Turning the forms' date-and-time pair into an instant, and back.
 *
 * The shop runs on Bahrain wall-clock and the database stores instants. Getting
 * the conversion wrong by concatenating a `Z` onto the pair would put every
 * recorded time three hours early — the same class of error as the UTC
 * `today()` that `src/lib/dates.ts` exists to prevent, and one that would
 * quietly reorder deliveries against counts.
 */

import { describe, expect, it } from "vitest";
import { bahrainDateOf, bahrainInstant, nowTimeInBahrain } from "./dates";

describe("bahrainInstant", () => {
  it("reads the pair as Bahrain wall-clock, not as UTC", () => {
    // 20:30 in Bahrain is 17:30Z. Concatenating "Z" would have given 20:30Z.
    expect(bahrainInstant("2026-12-12", "20:30")).toBe(
      "2026-12-12T17:30:00.000Z",
    );
  });

  it("handles a time that crosses midnight UTC", () => {
    // 01:00 Bahrain on the 12th is 22:00Z on the 11th.
    expect(bahrainInstant("2026-12-12", "01:00")).toBe(
      "2026-12-11T22:00:00.000Z",
    );
  });

  it("accepts seconds when a browser sends them", () => {
    expect(bahrainInstant("2026-12-12", "20:30:45")).toBe(
      "2026-12-12T17:30:45.000Z",
    );
  });

  it("records nothing for a half-filled form", () => {
    expect(bahrainInstant("2026-12-12", "")).toBeNull();
    expect(bahrainInstant("", "20:30")).toBeNull();
    expect(bahrainInstant("12/12/2026", "20:30")).toBeNull();
    expect(bahrainInstant("2026-12-12", "8pm")).toBeNull();
  });

  it("round-trips through bahrainDateOf", () => {
    // The business date a recorded moment belongs to must come back unchanged,
    // including for a late-evening count whose UTC date is the day before.
    for (const time of ["00:30", "09:00", "20:30", "23:59"]) {
      const at = bahrainInstant("2026-12-12", time)!;
      expect(bahrainDateOf(at)).toBe("2026-12-12");
    }
  });
});

describe("bahrainDateOf", () => {
  it("gives the shop's date, not the UTC one", () => {
    // 22:00Z on the 11th is already the 12th in Bahrain.
    expect(bahrainDateOf("2026-12-11T22:00:00.000Z")).toBe("2026-12-12");
  });

  it("is null for something that is not an instant", () => {
    expect(bahrainDateOf("not a time")).toBeNull();
  });
});

describe("nowTimeInBahrain", () => {
  it("is a 24-hour HH:MM reading", () => {
    expect(nowTimeInBahrain()).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
  });
});
