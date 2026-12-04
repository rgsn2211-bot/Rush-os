/**
 * Pagination for repository list queries.
 *
 * PostgREST caps every response at `max_rows` (1000 — see supabase/config.toml).
 * A bare `.select()` past that cap returns the first 1000 rows and **no error**,
 * so a query silently becomes a sample of itself. That is how the Profit Report
 * came to understate COGS: `inventory_usage` holds ~9,600 rows and the report
 * summed only the first 1,000 of them.
 *
 * `fetchAllPaged` walks the full result set in `max_rows`-sized windows.
 *
 * IMPORTANT — every paged query must carry a deterministic total order.
 * `.range()` maps onto SQL OFFSET/LIMIT, and without a stable ORDER BY Postgres
 * may return rows in a different order per request, so pages can overlap or skip
 * rows. Ordering by a non-unique column (a date, say) is not enough on its own:
 * add `id` as a final tiebreaker. `orderedById` does that for the common case.
 */

/**
 * A row exactly as PostgREST hands it back, before a `toDomain` mapper runs.
 * Loose on purpose — the repositories already map these through `(row: any)`
 * converters, and this keeps paging a drop-in change at each call site.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DbRow = Record<string, any>;

/** Must match `max_rows` in supabase/config.toml. */
export const PAGE_SIZE = 1000;

/** Guard against an unbounded loop if a backend ignores `.range()`. */
const MAX_PAGES = 1000;

/**
 * The slice of the PostgREST builder this helper needs: something that can be
 * windowed with `.range()` and awaited. Kept structural so the in-memory test
 * client satisfies it too.
 */
export interface RangeableQuery<T> {
  range(
    from: number,
    to: number,
  ): PromiseLike<{ data: T[] | null; error: unknown }>;
}

/**
 * Run `makeQuery` repeatedly over successive windows and concatenate the rows.
 *
 * `makeQuery` must build a **fresh** query each call — a PostgREST builder is
 * single-use, because awaiting it sends the request.
 *
 * @example
 * return fetchAllPaged<Row>(() =>
 *   orderedById(
 *     db.from("inventory_usage").select("*").gte("occurred_on", from),
 *   ),
 * );
 */
export async function fetchAllPaged<T>(
  makeQuery: () => RangeableQuery<T>,
  pageSize: number = PAGE_SIZE,
): Promise<T[]> {
  const all: T[] = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const from = page * pageSize;
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    if (error) throw error;

    const rows = data ?? [];
    all.push(...rows);

    // A short page means the result set is exhausted. An exactly-full page is
    // ambiguous, so we ask once more and get an empty page back.
    if (rows.length < pageSize) return all;
  }

  throw new Error(
    `fetchAllPaged exceeded ${MAX_PAGES} pages (${MAX_PAGES * pageSize} rows); ` +
      "the query is probably missing a stable order, so pages are repeating.",
  );
}

/**
 * Minimal shape of a builder that can be ordered — again structural, so both
 * the real client and the test client fit.
 */
export interface OrderableQuery {
  order(column: string, opts?: { ascending?: boolean }): unknown;
}

/**
 * Append `id` as a final ascending tiebreaker, making the row order total and
 * therefore safe to page through. Call it last, after any domain ordering.
 */
export function orderedById<Q extends OrderableQuery>(query: Q): Q {
  return query.order("id", { ascending: true }) as Q;
}
