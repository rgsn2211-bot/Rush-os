import { z } from "zod";
import { bahrainDateOf } from "@/lib/dates";

/**
 * The moment an event actually happened, where somebody recorded it.
 *
 * Always a UTC instant (`2026-12-04T17:30:00.000Z`), because that is what
 * `bahrainInstant` produces from the date-and-time pair the forms collect and
 * what PostgREST round-trips. The forms never send a local-looking string, so
 * accepting one would only widen what has to be reasoned about.
 *
 * `null` is a first-class value and means "nobody recorded this", which is the
 * truth for every row that predates the column. `undefined` means the request
 * said nothing about the time at all, which is NOT the same: a note corrected
 * on a historical count must leave its unknown moment unknown, and only an
 * explicit `null` erases a time the owner knows to be wrong.
 */
export const effectiveAt = z
  .string()
  .datetime({ message: "Use an ISO-8601 instant, e.g. 2026-12-04T17:30:00Z" });

/**
 * Why a timestamp and a business date cannot be allowed to contradict.
 *
 * `effective_on` / `purchased_on` decides which day — and therefore which
 * month's profit — a movement belongs to. `effective_at` only orders events
 * within a day. A record claiming to belong to 4 December while its moment
 * falls on the 5th has no single honest reading: either the date is wrong and
 * the loss is booked to the wrong month, or the time is wrong and deliveries
 * are ordered against the count wrongly. Both are corrections a person must
 * make, so the save is refused with both values named rather than one of them
 * being silently reinterpreted.
 *
 * Compared in BAHRAIN local time, not UTC: a count taken at 01:00 on the 4th
 * is `2026-12-03T22:00:00Z`, and comparing the UTC date would reject the very
 * late-evening and early-morning entries that are most likely to be real.
 */
export function effectiveAtMismatch(
  at: string | null | undefined,
  businessDate: string | null | undefined,
  label: string,
): string | null {
  if (at == null || businessDate == null) return null;
  const onDate = bahrainDateOf(at);
  if (onDate === null) return null;
  if (onDate === businessDate) return null;
  return `The ${label} time falls on ${onDate}, but the ${label} is dated ${businessDate}. Correct one of the two.`;
}

/**
 * Refuse the save, in the service, after the business date has been resolved.
 *
 * The Zod refinement below can only check a request that carries both fields;
 * the service is where the date actually lands — a count that omits
 * `effectiveOn` falls back to today, an edit falls back to the stored value —
 * so the real pair is only knowable here. Per the project rule, validation is
 * not left to the schema alone.
 */
export function assertEffectiveAtMatches(
  at: string | null | undefined,
  businessDate: string | null | undefined,
  label: string,
): void {
  const problem = effectiveAtMismatch(at, businessDate, label);
  if (problem) throw new Error(problem);
}

/**
 * The same rule as a Zod refinement, so the form shows it on the field rather
 * than as a server error after a round trip.
 *
 * Takes the two field names so one implementation serves both shapes: counts
 * carry `effectiveOn`, purchases carry `purchasedOn`.
 */
export function refineEffectiveAt<
  T extends { effectiveAt?: string | null | undefined },
>(dateKey: keyof T & string, label: string) {
  return (value: T, ctx: z.RefinementCtx): void => {
    const businessDate = value[dateKey];
    const problem = effectiveAtMismatch(
      value.effectiveAt,
      typeof businessDate === "string" ? businessDate : undefined,
      label,
    );
    if (problem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["effectiveAt"],
        message: problem,
      });
    }
  };
}
