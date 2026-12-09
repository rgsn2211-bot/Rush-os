import { CountImpactError } from "@/services/count-impact";

/**
 * Answer a change that was refused because it would leave an approved stock
 * count measured against a position that never happened.
 *
 * 409, not 400: the request was well formed and is allowed — it just has a
 * consequence the owner has not seen yet. The body carries the affected counts
 * so the page can show them and offer to go ahead, which it does by sending
 * `confirmCountImpact`.
 */
export function countImpactResponse(err: unknown): Response | null {
  if (!(err instanceof CountImpactError)) return null;
  return Response.json(
    { error: err.message, countImpact: err.impact },
    { status: 409 },
  );
}

/**
 * Whether the request says the owner has seen the affected counts.
 *
 * Read from the query string as well as the body, because rejecting and
 * cancelling are DELETEs and carry no body.
 */
export function readCountImpactConfirmation(
  request: Request,
  body?: unknown,
): { confirmCountImpact?: boolean } {
  const fromQuery =
    new URL(request.url).searchParams.get("confirmCountImpact") === "true";
  const fromBody =
    typeof body === "object" &&
    body !== null &&
    (body as { confirmCountImpact?: unknown }).confirmCountImpact === true;
  return { confirmCountImpact: fromQuery || fromBody };
}
