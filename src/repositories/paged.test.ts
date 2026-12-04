import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { fetchAllPaged, orderedById, PAGE_SIZE } from "./paged";

const db = (f: FakeDb) => f as unknown as SupabaseClient;

/** `n` rows, ids zero-padded so lexical and numeric order agree. */
function rows(
  n: number,
  over: (i: number) => Record<string, unknown> = () => ({}),
) {
  return Array.from({ length: n }, (_, i) => ({
    id: `row-${String(i).padStart(6, "0")}`,
    seq: i,
    ...over(i),
  }));
}

describe("fetchAllPaged", () => {
  it("matches the config.toml max_rows cap", () => {
    expect(PAGE_SIZE).toBe(1000);
  });

  it("returns every row past the 1000-row cap", async () => {
    const f = makeFakeDb({ ledger: rows(9651) });

    const all = await fetchAllPaged<{ seq: number }>(() =>
      orderedById(db(f).from("ledger").select("*")),
    );

    expect(all).toHaveLength(9651);
    // Not a single page's worth, and no row repeated or dropped.
    expect(new Set(all.map((r) => r.seq)).size).toBe(9651);
    expect(all.reduce((s, r) => s + r.seq, 0)).toBe((9650 * 9651) / 2);
  });

  it("is what a bare select gets wrong: the unpaged read stops at the cap", async () => {
    const f = makeFakeDb({ ledger: rows(9651) });

    // A bare select, windowed by the backend exactly as PostgREST does.
    const { data: capped } = await db(f)
      .from("ledger")
      .select("*")
      .range(0, PAGE_SIZE - 1);
    expect(capped).toHaveLength(1000);

    const paged = await fetchAllPaged(() =>
      orderedById(db(f).from("ledger").select("*")),
    );
    expect(paged).toHaveLength(9651);
  });

  it("asks once more when the last page is exactly full", async () => {
    const f = makeFakeDb({ ledger: rows(2000) });
    let requests = 0;

    const all = await fetchAllPaged(() => {
      requests++;
      return orderedById(db(f).from("ledger").select("*"));
    });

    expect(all).toHaveLength(2000);
    expect(requests).toBe(3); // 1000 + 1000 + an empty confirming page
  });

  it("handles an empty result and a single short page", async () => {
    const empty = makeFakeDb({ ledger: [] });
    expect(
      await fetchAllPaged(() =>
        orderedById(db(empty).from("ledger").select("*")),
      ),
    ).toEqual([]);

    const few = makeFakeDb({ ledger: rows(3) });
    expect(
      await fetchAllPaged(() =>
        orderedById(db(few).from("ledger").select("*")),
      ),
    ).toHaveLength(3);
  });

  it("keeps filters applied on every page", async () => {
    const f = makeFakeDb({
      ledger: rows(3000, (i) => ({ kind: i % 3 === 0 ? "keep" : "drop" })),
    });

    const all = await fetchAllPaged<{ kind: string }>(() =>
      orderedById(db(f).from("ledger").select("*").eq("kind", "keep")),
    );

    expect(all).toHaveLength(1000);
    expect(all.every((r) => r.kind === "keep")).toBe(true);
  });

  it("preserves a domain ordering, with id only as the tiebreaker", async () => {
    // Three days, 500 rows each, inserted interleaved.
    const seed = Array.from({ length: 1500 }, (_, i) => ({
      id: `row-${String(i).padStart(6, "0")}`,
      occurred_on: ["2026-08-03", "2026-08-01", "2026-08-02"][i % 3],
    }));
    const f = makeFakeDb({ ledger: seed });

    const all = await fetchAllPaged<{ occurred_on: string }>(() =>
      orderedById(
        db(f)
          .from("ledger")
          .select("*")
          .order("occurred_on", { ascending: true }),
      ),
    );

    expect(all).toHaveLength(1500);
    const dates = all.map((r) => r.occurred_on);
    expect(dates).toEqual([...dates].sort());
  });

  it("throws rather than loop forever if the backend ignores the window", async () => {
    const f = makeFakeDb({ ledger: rows(5) });

    // A query whose range() is a no-op always returns a full page.
    const stuck = () => ({
      range: async () => ({ data: rows(2), error: null }),
    });

    await expect(fetchAllPaged(stuck, 2)).rejects.toThrow(
      /missing a stable order/,
    );
    expect(f.tables.ledger).toHaveLength(5);
  });

  it("surfaces a query error instead of returning a partial set", async () => {
    const failing = () => ({
      range: async () => ({ data: null, error: { message: "boom" } }),
    });

    await expect(fetchAllPaged(failing)).rejects.toEqual({ message: "boom" });
  });
});
