/**
 * A key identifying one submission attempt, so a repeat of the same attempt
 * changes nothing.
 *
 * The key belongs to the *attempt*, not to the form: it is minted when the form
 * is filled in and kept until the submission succeeds, so a double-click, a
 * retry after a timeout, or a request sent twice over a flaky connection all
 * carry the same key and the server records the action once. After a success a
 * fresh key is taken, so recording a genuinely second payment of the same amount
 * on the same day works perfectly well — which matters, because two card payouts
 * of 24.565 BHD on 2026-11-24 were both real.
 *
 * `crypto.randomUUID` is available in every browser the tablet and the owner's
 * phone run, and in Node 19+. The fallback is there only so a non-secure context
 * (plain HTTP on a local network) degrades to a usable key rather than throwing.
 */
export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}
