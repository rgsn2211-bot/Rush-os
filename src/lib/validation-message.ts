/**
 * The message to show when the server rejects a form.
 *
 * The API routes return `parsed.error.flatten()`, which splits issues into
 * `formErrors` (issues on the object itself) and `fieldErrors` (issues on a
 * named field). Every form read only `formErrors[0]`, so any issue attached to a
 * field — which is most of them, including "enter the cost, or tick 'received
 * free of charge'" — was dropped and the owner saw a generic "Failed to …".
 *
 * `flatten()` keys `fieldErrors` by the FIRST path segment only, so a nested
 * issue on `items[0].unitCostFils` arrives under `items`. Reading both buckets
 * is therefore enough; nothing needs to know the shape of the form.
 */
export function firstValidationMessage(
  error: unknown,
  fallback: string,
): string {
  // Several routes answer with a plain sentence instead of a Zod error.
  if (typeof error === "string" && error.trim()) return error;
  if (!error || typeof error !== "object") return fallback;

  const e = error as {
    formErrors?: unknown;
    fieldErrors?: Record<string, unknown>;
  };

  const fromForm = firstString(e.formErrors);
  if (fromForm) return fromForm;

  for (const messages of Object.values(e.fieldErrors ?? {})) {
    const first = firstString(messages);
    if (first) return first;
  }
  return fallback;
}

function firstString(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const v of value) {
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}
