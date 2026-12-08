import { z } from "zod";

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
export const inventoryCountCreateSchema = z.object({
  notes: z.string().trim().optional(),
  effectiveOn: effectiveOn.optional(),
  items: z.array(countLine).min(1, "Count at least one item"),
});
export type InventoryCountCreateInput = z.infer<
  typeof inventoryCountCreateSchema
>;

/**
 * Owner edit of a submitted count — pending or already approved. The item
 * array replaces the stored lines wholesale, so the owner can fix a mistyped
 * quantity, drop a line, or add an item the worker missed. Editing an approved
 * count re-runs the reconciliation, so stock follows the corrected numbers.
 */
export const inventoryCountEditSchema = z.object({
  notes: z.string().trim().nullable().optional(),
  effectiveOn: effectiveOn.optional(),
  items: z.array(countLine).min(1, "A count needs at least one item"),
});
export type InventoryCountEditInput = z.infer<typeof inventoryCountEditSchema>;

/**
 * Purchases the owner says arrived AFTER the shelf was counted.
 *
 * Only ever meaningful for a delivery dated on the count's own day. Stock
 * movements carry a date, not a time, so whether the van came before or after
 * closing cannot be derived from the data — only asked. Not stored on the
 * count: it is asked again every time a count is reconciled, so a stale answer
 * can never be silently reused.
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
  fingerprint: previewFingerprint,
});
