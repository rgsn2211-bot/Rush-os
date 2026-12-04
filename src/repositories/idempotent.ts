import type { SupabaseClient } from "@supabase/supabase-js";

/** Postgres: unique constraint violation. */
const UNIQUE_VIOLATION = "23505";

/**
 * True when an error from PostgREST is a unique-index collision.
 *
 * Supabase surfaces the SQLSTATE in `code`, but not every transport does, so the
 * message is checked too rather than relying on one shape.
 */
export function isUniqueViolation(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown };
  if (e.code === UNIQUE_VIOLATION) return true;
  return (
    typeof e.message === "string" &&
    /duplicate key value violates unique constraint/i.test(e.message)
  );
}

/**
 * Insert a row, or return the one an earlier identical submission already
 * created.
 *
 * This is what "idempotency key" means in practice: a double-click, a retry
 * after a timeout, a request sent twice over a flaky connection — all carry the
 * same key, and the second one must change nothing and still report success.
 * Raising an error instead would be worse than useless: the owner would see a
 * failure for an action that did in fact go through, and record it again.
 *
 * It is written insert-first rather than check-then-insert on purpose. Checking
 * first leaves a window in which two concurrent requests both find nothing and
 * both insert; the unique index closes that window, so the collision is caught
 * from the database rather than guessed at beforehand.
 *
 * Note what this does NOT do: it never compares amounts, dates or channels. Two
 * card payouts of 24.565 BHD were both recorded on 2026-11-24 and both were
 * real. Resemblance is not identity, and only the key decides.
 */
export async function insertIdempotent<T>(
  db: SupabaseClient,
  table: string,
  row: Record<string, unknown>,
  idempotencyKey: string | null | undefined,
  map: (row: Record<string, unknown>) => T,
): Promise<{ record: T; replayed: boolean }> {
  const { data, error } = await db
    .from(table)
    .insert({ ...row, idempotency_key: idempotencyKey ?? null })
    .select("*")
    .single();

  if (!error) return { record: map(data), replayed: false };

  // Without a key there is nothing to recover by, so the error stands.
  if (!idempotencyKey || !isUniqueViolation(error)) throw error;

  const { data: existing, error: lookupError } = await db
    .from(table)
    .select("*")
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();

  if (lookupError) throw lookupError;
  if (!existing) {
    // Some other unique index was hit, not this key's. Surface the original.
    throw error;
  }

  return { record: map(existing), replayed: true };
}
