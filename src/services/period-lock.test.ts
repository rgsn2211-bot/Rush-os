import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { getPeriodLockState, closePeriod } from "./money";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * The ENFORCEMENT is on the tables, as triggers, and is proved against a real
 * Postgres in `supabase/tests/period_lock.sql` — including that a direct
 * INSERT, UPDATE and DELETE into a closed period are each refused by a writer
 * that calls no service at all, and that reconciling a closed month still
 * works.
 *
 * These assert what the SERVICE decides: that the current lock is the most
 * recent decision and not the latest date, and that re-opening has to be an
 * explicit null rather than an omission.
 */

function lockRow(
  seq: number,
  lockedThrough: string | null,
  note: string | null = null,
): Record<string, unknown> {
  return {
    id: `l-${seq}`,
    seq,
    locked_through: lockedThrough,
    note,
    created_by: OWNER,
    // Deliberately identical across rows: `now()` is the transaction's start
    // time, so two decisions made in one transaction really do share it. The
    // ordering must not depend on this column.
    created_at: "2026-10-01T00:00:00Z",
  };
}

const seed = (rows: Record<string, unknown>[] = []) =>
  makeFakeDb({ period_locks: rows });

describe("getPeriodLockState", () => {
  it("reports nothing closed when no decision has been made", async () => {
    // Five months of books exist and none of them is closed. The page has to
    // be able to say that as a fact, rather than showing a blank.
    const state = await getPeriodLockState(db(seed()));
    expect(state.lockedThrough).toBeNull();
    expect(state.history).toEqual([]);
  });

  it("takes the most recent decision, not the latest date", async () => {
    // Closed through March, then re-opened to February. If the later date won,
    // a re-opening could never take effect and a mistake in a closed month
    // would be unfixable.
    const state = await getPeriodLockState(
      db(
        seed([
          lockRow(1, "2026-03-31", "march closed"),
          lockRow(2, "2026-02-28", "re-opened to fix a category"),
        ]),
      ),
    );
    expect(state.lockedThrough).toBe("2026-02-28");
  });

  it("reads a re-opening as nothing closed", async () => {
    const state = await getPeriodLockState(
      db(seed([lockRow(1, "2026-03-31"), lockRow(2, null, "all re-opened")])),
    );
    expect(state.lockedThrough).toBeNull();
  });

  it("keeps every decision, so what was closed when is on the record", async () => {
    // Re-opening inserts rather than deletes: the fact that March was closed
    // survives its re-opening, and the newest decision is listed first.
    const state = await getPeriodLockState(
      db(
        seed([
          lockRow(1, "2026-03-31", "closed"),
          lockRow(2, null, "re-opened"),
          lockRow(3, "2026-04-30", "closed again"),
        ]),
      ),
    );
    expect(state.history).toHaveLength(3);
    expect(state.history[0].lockedThrough).toBe("2026-04-30");
    expect(state.history.map((h) => h.note)).toEqual([
      "closed again",
      "re-opened",
      "closed",
    ]);
  });
});

describe("closePeriod", () => {
  it("records the date the books are closed through", async () => {
    const f = seed();
    await closePeriod(
      db(f),
      { lockedThrough: "2026-09-30", note: "September reconciled" },
      OWNER,
    );
    const call = f.rpcCalls.find((c) => c.fn === "set_period_lock");
    expect(call).toBeTruthy();
    expect(call!.args.p_locked_through).toBe("2026-09-30");
    expect(call!.args.p_note).toBe("September reconciled");
  });

  it("re-opens through a different function, on an explicit null", async () => {
    // Two separate functions rather than one taking a nullable date, so a
    // dropped field can never be read as "unlock everything".
    const f = seed();
    await closePeriod(db(f), { lockedThrough: null, note: "re-opened" }, OWNER);
    expect(f.rpcCalls.some((c) => c.fn === "set_period_lock")).toBe(false);
    const call = f.rpcCalls.find((c) => c.fn === "clear_period_lock");
    expect(call!.args.p_note).toBe("re-opened");
  });

  it("sends no note as null, not as an empty string", async () => {
    const f = seed();
    await closePeriod(db(f), { lockedThrough: "2026-09-30" }, OWNER);
    const call = f.rpcCalls.find((c) => c.fn === "set_period_lock")!;
    expect(call.args.p_note).toBeNull();
  });
});
