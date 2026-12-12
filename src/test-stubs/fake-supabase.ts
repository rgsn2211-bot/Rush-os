/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A tiny in-memory stand-in for a Supabase PostgREST client — just enough of
 * the query builder (insert / select / update / delete with eq/neq/in/gt/gte/
 * lt/lte/not/order/single/maybeSingle/limit/range) to drive the services in
 * unit tests. Tables (and cost-free "views") are plain arrays seeded by the
 * test.
 *
 * `order` really sorts and `range` really windows, so tests can exercise the
 * pagination in src/repositories/paged.ts — including the ordering it depends
 * on. A `range` without a total order is exactly the bug that made the Profit
 * Report wrong, so the stub must not paper over it.
 */

export type Row = Record<string, any>;
type Filter = { kind: string; col: string; val: any };

/**
 * The partial unique indexes the migrations create, so an insert the real
 * database would refuse is refused here too.
 *
 * Without these the stub happily accepted a duplicate idempotency key, which
 * made the replay path untestable: every "the same submission twice" test passed
 * by inserting two rows. They are declared centrally rather than per test so no
 * test can accidentally rely on a constraint that production has.
 *
 * All are `WHERE <col> IS NOT NULL`, so a null never collides — which is why an
 * action submitted with no key at all is never deduplicated.
 */
/**
 * Columns the real database fills with a `bigserial`, so insertion order is
 * exercised here rather than assumed.
 *
 * `inventory_cost_history.seq` is the order its running position chain is read
 * in. Without this the stub left `seq` undefined, every row compared equal, and
 * an ordering test passed only because the rows happened to come back in
 * insertion order — i.e. it proved nothing.
 */
const SERIAL_COLUMNS: Record<string, string> = {
  inventory_cost_history: "seq",
};

const UNIQUE_NOT_NULL: Record<string, string[]> = {
  expenses: ["idempotency_key"],
  settlement_payments: ["idempotency_key"],
  register_cash_outs: ["idempotency_key"],
};

import { COUNT_APPLIERS } from "./count-appliers";

class Builder implements PromiseLike<{ data: any; error: any }> {
  private op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  /** Columns forming the conflict target of an upsert, from `onConflict`. */
  private conflictCols: string[] = [];
  private payload: Row[] = [];
  private patch: Row = {};
  private filters: Filter[] = [];
  private returning = false;
  private wantSingle = false;
  private singleOptional = false;
  private orderBy: { col: string; ascending: boolean }[] = [];
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;
  private limitCount: number | null = null;

  constructor(
    private store: Record<string, Row[]>,
    private table: string,
  ) {}

  insert(rows: Row | Row[]) {
    this.op = "insert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }
  /**
   * Insert, or replace the row already holding the same conflict key.
   *
   * Only as much of PostgREST's upsert as this codebase uses: a comma-separated
   * `onConflict` naming the columns, and whole-row replacement on a hit. With
   * no `onConflict` it behaves as a plain insert, which is also what PostgREST
   * does when the table has no other unique constraint to infer.
   */
  upsert(rows: Row | Row[], opts?: { onConflict?: string }) {
    this.op = "upsert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    this.conflictCols = (opts?.onConflict ?? "")
      .split(",")
      .map((c) => c.trim())
      .filter((c) => c !== "");
    return this;
  }
  update(patch: Row) {
    this.op = "update";
    this.patch = patch;
    return this;
  }
  delete() {
    this.op = "delete";
    return this;
  }
  select(_cols?: string) {
    this.returning = true;
    return this;
  }
  eq(col: string, val: any) {
    this.filters.push({ kind: "eq", col, val });
    return this;
  }
  neq(col: string, val: any) {
    this.filters.push({ kind: "neq", col, val });
    return this;
  }
  in(col: string, val: any[]) {
    this.filters.push({ kind: "in", col, val });
    return this;
  }
  gt(col: string, val: any) {
    this.filters.push({ kind: "gt", col, val });
    return this;
  }
  gte(col: string, val: any) {
    this.filters.push({ kind: "gte", col, val });
    return this;
  }
  lt(col: string, val: any) {
    this.filters.push({ kind: "lt", col, val });
    return this;
  }
  lte(col: string, val: any) {
    this.filters.push({ kind: "lte", col, val });
    return this;
  }
  not(col: string, _op: string, val: any) {
    this.filters.push({ kind: "not_is", col, val });
    return this;
  }
  /**
   * PostgREST's `.is()`: the only way to filter on NULL, since `.eq(col, null)`
   * compares with `=` and matches nothing. An unpaid expense is one whose
   * `paid_on` IS NULL, so accounts payable cannot be read without it.
   */
  is(col: string, val: any) {
    this.filters.push({ kind: "is", col, val });
    return this;
  }
  order(col?: string, opts?: { ascending?: boolean }) {
    if (col) this.orderBy.push({ col, ascending: opts?.ascending !== false });
    return this;
  }
  limit(n: number) {
    this.limitCount = n;
    return this;
  }
  /** Inclusive window, as PostgREST's `.range(from, to)` is. */
  range(from: number, to: number) {
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }
  single() {
    this.wantSingle = true;
    return this;
  }
  maybeSingle() {
    this.wantSingle = true;
    this.singleOptional = true;
    return this;
  }

  private rows(): Row[] {
    return (this.store[this.table] ??= []);
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) => {
      const v = row[f.col];
      switch (f.kind) {
        case "eq":
          return v === f.val;
        case "neq":
          return v !== f.val;
        case "in":
          return f.val.includes(v);
        case "gt":
          return v > f.val;
        case "gte":
          return v >= f.val;
        case "lt":
          return v < f.val;
        case "lte":
          return v <= f.val;
        case "not_is":
          return v !== f.val && v !== null && v !== undefined;
        case "is":
          // `.is(col, null)` must treat a row that simply lacks the key as
          // NULL, which is what the database would hold.
          return f.val === null
            ? v === null || v === undefined
            : v === f.val;
        default:
          return true;
      }
    });
  }

  private exec(): { data: any; error: any } {
    const rows = this.rows();
    if (this.op === "upsert") {
      const key = (r: Row) => this.conflictCols.map((c) => r[c]).join("\u0000");
      const upserted: Row[] = [];
      for (const p of this.payload) {
        const at =
          this.conflictCols.length > 0
            ? rows.findIndex((r) => key(r) === key(p))
            : -1;
        if (at >= 0) {
          // Replace in place, keeping the row's identity and position so a
          // second answer overwrites the first rather than adding to it.
          rows[at] = { ...rows[at], ...p, updated_at: new Date().toISOString() };
          upserted.push(rows[at]);
        } else {
          const fresh: Row = {
            id: p.id ?? crypto.randomUUID(),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...p,
          };
          rows.push(fresh);
          upserted.push(fresh);
        }
      }
      return { data: this.returning ? upserted : null, error: null };
    }

    if (this.op === "insert") {
      const serial = SERIAL_COLUMNS[this.table];
      // Continues from the highest value present, as a sequence does, so a
      // seeded fixture and a fresh insert cannot collide.
      let next = serial
        ? rows.reduce((max, r) => Math.max(max, Number(r[serial]) || 0), 0) + 1
        : 0;

      const inserted: Row[] = this.payload.map((p) => ({
        id: p.id ?? crypto.randomUUID(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...(serial ? { [serial]: next++ } : {}),
        ...p,
      }));

      for (const col of UNIQUE_NOT_NULL[this.table] ?? []) {
        for (const row of inserted) {
          const value = row[col];
          if (value === null || value === undefined) continue;
          if (rows.some((r) => r[col] === value)) {
            // Shaped like PostgREST's report of a unique violation, which is
            // what `insertIdempotent` recovers from.
            return {
              data: null,
              error: {
                code: "23505",
                message:
                  `duplicate key value violates unique constraint ` +
                  `"${this.table}_${col}_uidx"`,
              },
            };
          }
        }
      }

      rows.push(...inserted);
      if (!this.returning) return { data: null, error: null };
      return this.wantSingle
        ? { data: clone(inserted[0]), error: null }
        : { data: clone(inserted), error: null };
    }
    if (this.op === "update") {
      for (const r of rows) if (this.matches(r)) Object.assign(r, this.patch);
      return { data: null, error: null };
    }
    if (this.op === "delete") {
      this.store[this.table] = rows.filter((r) => !this.matches(r));
      return { data: null, error: null };
    }
    // select
    let found = rows.filter((r) => this.matches(r));

    for (const { col, ascending } of [...this.orderBy].reverse()) {
      found = stableSort(found, (a, b) => {
        const cmp = compare(a[col], b[col]);
        return ascending ? cmp : -cmp;
      });
    }

    if (this.wantSingle) {
      if (found.length === 0) {
        return this.singleOptional
          ? { data: null, error: null }
          : { data: null, error: { code: "PGRST116" } };
      }
      return { data: clone(found[0]), error: null };
    }

    if (this.rangeFrom !== null && this.rangeTo !== null) {
      found = found.slice(this.rangeFrom, this.rangeTo + 1);
    }
    if (this.limitCount !== null) found = found.slice(0, this.limitCount);

    return { data: clone(found), error: null };
  }

  then<T, R = never>(
    onF?: ((v: { data: any; error: any }) => T | PromiseLike<T>) | null,
    onR?: ((reason: any) => R | PromiseLike<R>) | null,
  ): Promise<T | R> {
    return Promise.resolve(this.exec()).then(onF, onR);
  }
}

/** NULLs last on an ascending sort, as Postgres does by default. */
function compare(a: any, b: any): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function stableSort<T>(rows: T[], cmp: (a: T, b: T) => number): T[] {
  return rows
    .map((row, i) => ({ row, i }))
    .sort((x, y) => cmp(x.row, y.row) || x.i - y.i)
    .map(({ row }) => row);
}

function clone<T>(v: T): T {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
}

export interface RpcCall {
  fn: string;
  args: Row;
}

export interface FakeDb {
  from(table: string): Builder;
  tables: Record<string, Row[]>;
  /**
   * Postgres functions called through `db.rpc`.
   *
   * Deliberately a recorder, not an implementation. Operations that must be
   * atomic live in SQL, and re-implementing them here in TypeScript would mean
   * the tests passed against a second copy of the logic that production never
   * runs — the worst kind of green. So these tests assert what the service
   * DECIDED (which account, what total, which reason), and the SQL tests under
   * `supabase/tests/` assert what the database DID.
   *
   * Two exceptions, listed in `COUNT_APPLIERS`: `apply_count_approval` and
   * `revert_count_stock`. They are still recorded, and additionally their
   * WRITES are performed, because editing an approved count is two
   * transactions and the second one's plan is computed from the position the
   * first left behind — a pure recorder makes the service compute that plan
   * against stock the revert never touched. Only the writing is emulated; the
   * transaction, the locks, the staleness guard and the status gate are not,
   * and are asserted against a real engine in
   * `supabase/tests/count_approval.sql`. See src/test-stubs/count-appliers.ts.
   */
  rpcCalls: RpcCall[];
  rpc(fn: string, args?: Row): Promise<{ data: unknown; error: unknown }>;
  /** Make the next call to `fn` fail, to check the service surfaces it. */
  failRpc(fn: string, message: string): void;
  /**
   * What `fn` returns. Still not an implementation: the function's effect on
   * rows is asserted in SQL. This only lets a test follow a returned id through
   * the service that asked for it.
   */
  returnRpc(fn: string, data: unknown): void;
}

export function makeFakeDb(seed: Record<string, Row[]> = {}): FakeDb {
  const tables: Record<string, Row[]> = {};
  // Seeded rows get the same `created_at`/`updated_at` an INSERT would. Every
  // table in this schema declares both NOT NULL DEFAULT now(), so a seeded row
  // without them is a row the database could not hold — and code that reads one
  // then crashes on `undefined` in tests while working in production, or worse,
  // passes in tests while the production row behaves differently.
  const stamp = new Date().toISOString();
  for (const [k, v] of Object.entries(seed))
    tables[k] = v.map((r) => ({ created_at: stamp, updated_at: stamp, ...r }));
  const rpcCalls: RpcCall[] = [];
  const rpcFailures = new Map<string, string>();
  const rpcReturns = new Map<string, unknown>();
  const self: FakeDb = {
    tables,
    rpcCalls,
    from(table: string) {
      return new Builder(tables, table);
    },
    async rpc(fn: string, args: Row = {}) {
      rpcCalls.push({ fn, args });
      const failure = rpcFailures.get(fn);
      if (failure !== undefined) {
        rpcFailures.delete(fn);
        return { data: null, error: { message: failure } };
      }
      // The two count appliers also write. Everything else is recorded only.
      const applier = COUNT_APPLIERS[fn];
      if (applier) await applier(self, args);
      return { data: rpcReturns.get(fn) ?? null, error: null };
    },
    failRpc(fn: string, message: string) {
      rpcFailures.set(fn, message);
    },
    returnRpc(fn: string, data: unknown) {
      rpcReturns.set(fn, data);
    },
  };
  return self;
}
