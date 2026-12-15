import { z } from "zod";
import { effectiveAt, refineEffectiveAt } from "./effective-at";

/**
 * The business date a count's shrinkage is reported on. Independent of when
 * the shelves were counted and when the owner approved it: counting August's
 * shelves for a July close books the loss to July so both months read true.
 */
const effectiveOn = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date");

const countLine = z.object({
  inventoryItemId: z.string().uuid(),
  countedStockQty: z.number().nonnegative("Counted quantity cannot be negative"),
});

/**
 * What a worker submits for a physical stock count. Each line's quantity is
 * entered in the item's STOCK unit (what the worker sees on the shelf); the
 * service converts it to base units and snapshots the expected on-hand before
 * storing. Items the worker did not count are simply omitted from the array.
 */
export const inventoryCountCreateSchema = z
  .object({
    notes: z.string().trim().optional(),
    effectiveOn: effectiveOn.optional(),
    /**
     * When the shelves were actually counted. The worker form prefills the
     * current Bahrain time and lets it be changed; a submission that omits it
     * records no moment at all rather than a convenient one.
     */
    effectiveAt: effectiveAt.optional(),
    items: z.array(countLine).min(1, "Count at least one item"),
  })
  .superRefine(refineEffectiveAt("effectiveOn", "count"));
export type InventoryCountCreateInput = z.infer<
  typeof inventoryCountCreateSchema
>;

/**
 * Owner edit of a submitted count — pending or already approved. The item
 * array replaces the stored lines wholesale, so the owner can fix a mistyped
 * quantity, drop a line, or add an item the worker missed. Editing an approved
 * count re-runs the reconciliation, so stock follows the corrected numbers.
 */
export const inventoryCountEditSchema = z
  .object({
    notes: z.string().trim().nullable().optional(),
    effectiveOn: effectiveOn.optional(),
    /**
     * Absent leaves a recorded moment — or a historical unknown — exactly as it
     * is. An explicit `null` erases a time the owner knows to be wrong, which
     * is a different intention and has to be expressible.
     */
    effectiveAt: effectiveAt.nullable().optional(),
    items: z.array(countLine).min(1, "A count needs at least one item"),
  })
  .superRefine(refineEffectiveAt("effectiveOn", "count"));
export type InventoryCountEditInput = z.infer<typeof inventoryCountEditSchema>;

/**
 * Purchases the owner says arrived AFTER the shelf was counted.
 *
 * Only ever meaningful for a delivery dated on the count's own day, where a
 * date alone cannot settle the order.
 *
 * This answer IS now stored, in `count_receipt_order` (migration 20260820).
 * The earlier design discarded it deliberately, so that a stale answer could
 * never be silently reused — but the cost of that was asking the owner the
 * same unanswerable question on every re-run, weeks after the fact, and two
 * re-run buttons that disagreed because only one of them sent it. Saving it
 * makes the question asked once.
 *
 * The staleness worry is handled where it belongs instead: a judgement about
 * one fixed pair of events does not rot, and what CAN invalidate it — a change
 * to the delivery's date or recorded time — raises the count-impact warning
 * with a re-run offered. A list of ids, so an absence is not an answer; the
 * review page sends a decision for every delivery it displayed.
 */
export const receivedAfterCount = z.array(z.string().uuid()).optional();

/**
 * The digest of the preview the owner was looking at.
 *
 * Sent back with the approval so a page whose figures have moved — a delivery
 * landed, waste was approved, a POS file was imported — is refused instead of
 * booking numbers the owner never saw.
 */
export const previewFingerprint = z.string().min(1).max(200).optional();

/**
 * Owner acts on ONE line of an approved count.
 *
 * - `exclude_keep_stock` — the shelf really holds the counted amount, but the
 *   variance is not a real loss or gain, so stop reporting it.
 * - `exclude_revert_stock` — the line was simply wrong: undo its stock change
 *   as well.
 * - `restore` — put an excluded line back.
 */
export const countLineActionSchema = z.object({
  inventoryItemId: z.string().uuid(),
  action: z.enum(["exclude_keep_stock", "exclude_revert_stock", "restore"]),
});
export type CountLineActionInput = z.infer<typeof countLineActionSchema>;

/** approve/reject a pending count; void reverses an approved one. */
export const inventoryCountReviewSchema = z.object({
  /**
   * `rerun` re-measures an already-approved count against the books as they
   * stand now, keeping every counted number. It is the remedy when something
   * the count's expected position folded in has since changed — a pending
   * delivery rejected, a pending waste entry re-sized. See
   * `src/services/count-impact.ts`.
   */
  action: z.enum(["approve", "reject", "void", "rerun"]),
  receivedAfterCount,
  /**
   * Deliveries whose SAVED ordering answer the owner is withdrawing, so the
   * recorded times decide instead.
   *
   * The way back out of a judgement a fact has overtaken: the answer was saved
   * because nothing could settle the order at the time, and it outranks the
   * timestamps on purpose. Once a real arrival time exists, keeping it would
   * hold the count to the older evidence.
   */
  forgetSavedOrderFor: z.array(z.string().uuid()).optional(),
  fingerprint: previewFingerprint,
});
