/**
 * Date helpers for Rush OS.
 *
 * The shop runs in Bahrain (UTC+3). "Today" for the business must be the local
 * Bahrain date, NOT the server's UTC date. Deriving it from
 * `new Date().toISOString()` (UTC) is wrong between 00:00–02:59 Bahrain time,
 * when UTC is still the previous calendar day — that mismatch is what rejected
 * the after-midnight Daily Closing / Sales By Item uploads.
 */

const BAHRAIN_TZ = "Asia/Bahrain";

/**
 * Today's business date in Bahrain, as a `YYYY-MM-DD` string.
 * `en-CA` formats dates as `YYYY-MM-DD`, and `timeZone` shifts the wall-clock
 * date into Bahrain local time before formatting.
 */
export function todayInBahrain(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: BAHRAIN_TZ }).format(
    new Date(),
  );
}

/**
 * A Bahrain business day as a half-open range of INSTANTS, for querying a
 * `timestamptz` column.
 *
 * `occurred_at` and `created_at` are `timestamptz`. Filtering them with a naive
 * string — `.gte("occurred_at", "2026-12-05T00:00:00")` — hands Postgres a
 * timestamp with no zone, which it reads in the session's zone. That is UTC,
 * so "today in Bahrain" was being asked as 03:00 today to 02:59 tomorrow,
 * Bahrain time. Anything logged between midnight and 03:00 landed on the
 * previous day, and a worker's own "today" list would not show what they had
 * just entered.
 *
 * Bahrain is UTC+3 all year and observes no daylight saving, so a fixed offset
 * is correct and stays correct. In a DST zone this would need the zone name,
 * not an offset, and would be wrong twice a year.
 *
 * Half-open, like `Period`: the old code closed the window at
 * `T23:59:59.999`, which also drops anything in the final millisecond.
 */
export interface DayRange {
  /** First instant of the day, inclusive. */
  startInclusive: string;
  /** First instant of the NEXT day, exclusive. */
  endExclusive: string;
}

const BAHRAIN_OFFSET = "+03:00";

/** One Bahrain calendar day as an instant range. */
export function bahrainDayRange(date: string): DayRange {
  return {
    startInclusive: `${date}T00:00:00${BAHRAIN_OFFSET}`,
    endExclusive: `${addDays(date, 1)}T00:00:00${BAHRAIN_OFFSET}`,
  };
}

/**
 * A range of Bahrain calendar days as an instant range, from a `Period`.
 *
 * `toExclusive` is already the day after the period, so it becomes that day's
 * first instant.
 */
export function bahrainPeriodRange(period: {
  fromInclusive: string;
  toExclusive: string;
}): DayRange {
  return {
    startInclusive: `${period.fromInclusive}T00:00:00${BAHRAIN_OFFSET}`,
    endExclusive: `${period.toExclusive}T00:00:00${BAHRAIN_OFFSET}`,
  };
}

/**
 * A reporting period as a half-open range: fromInclusive <= date < toExclusive.
 * All range queries in the app share this one convention so period edges never
 * double-count or drop a day.
 */
export interface Period {
  /** First day of the period (inclusive), YYYY-MM-DD. */
  fromInclusive: string;
  /** Day AFTER the last day of the period (exclusive), YYYY-MM-DD. */
  toExclusive: string;
  /** The human-facing last day of the period (inclusive), YYYY-MM-DD. */
  toInclusive: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Add days to a YYYY-MM-DD string (UTC math on plain calendar dates). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split("T")[0];
}

/** The month a YYYY-MM-DD date belongs to, as [inclusive, exclusive) bounds. */
export function monthBoundsOf(date: string): Period {
  const [y, m] = date.split("-").map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 1));
  const fromInclusive = from.toISOString().split("T")[0];
  const toExclusive = to.toISOString().split("T")[0];
  return { fromInclusive, toExclusive, toInclusive: addDays(toExclusive, -1) };
}

/**
 * Resolve report search params into a Period. Both dates are the human
 * INCLUSIVE form (?from=2026-07-01&to=2026-07-31); the exclusive bound is
 * derived here. Missing or malformed input falls back to the current Bahrain
 * month, and a reversed range is swapped rather than rejected.
 */
export function resolvePeriod(from?: string, to?: string): Period {
  if (!from || !to || !DATE_RE.test(from) || !DATE_RE.test(to)) {
    return monthBoundsOf(todayInBahrain());
  }
  const [lo, hi] = from <= to ? [from, to] : [to, from];
  return { fromInclusive: lo, toExclusive: addDays(hi, 1), toInclusive: hi };
}
