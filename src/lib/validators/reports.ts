import { z } from "zod";

/**
 * Owner marks a waste or count-shrinkage record as not-really-a-loss.
 *
 * `qtyBase` is optional: omit it to adjust the whole record, or give a smaller
 * amount (in the item's BASE unit, matching how the ledger stores it) to split
 * the record and adjust only that portion — "half the napkins were used, half
 * really did go missing".
 */
export const reclassifyUsageSchema = z.object({
  usageId: z.string().uuid(),
  toClass: z.enum(["used", "sold"]),
  qtyBase: z.number().positive("Quantity must be greater than 0").optional(),
  note: z.string().trim().max(500).optional(),
});
export type ReclassifyUsageInput = z.infer<typeof reclassifyUsageSchema>;

/** Undo an adjustment, restoring the record to what its source implies. */
export const revertUsageSchema = z.object({
  usageId: z.string().uuid(),
});

/**
 * Preview, or apply, a retroactive cost restatement.
 *
 * The rate is in fils per BASE unit and may be fractional — milk is 0.54
 * fils/ml and lids 5.33 fils/piece, so rounding the rate to whole fils would be
 * an 85% error on the first and a 6% error on the second. Only amounts derived
 * from it are whole fils (CLAUDE.md's money rule is about amounts, not rates).
 *
 * `periodFrom` / `periodTo` are optional: omit both for all of the item's
 * history, which the service resolves to its first consumption and today before
 * anything is stored.
 */
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const restatementPreviewSchema = z.object({
  inventoryItemId: z.string().uuid(),
  newRateFils: z
    .number()
    .min(0, "Cost cannot be negative")
    .max(1_000_000, "That cost looks wrong — check the unit"),
  periodFrom: z.string().regex(DATE, "Use YYYY-MM-DD").nullish(),
  periodTo: z.string().regex(DATE, "Use YYYY-MM-DD").nullish(),
});
export type RestatementPreviewInput = z.infer<typeof restatementPreviewSchema>;

export const restatementApplySchema = restatementPreviewSchema.extend({
  note: z.string().trim().max(500).optional(),
  /** Also switch the item to fixed costing at this rate, going forward. */
  setItemFixed: z.boolean().optional(),
  /**
   * The owner's decision that this restatement should win over the days it
   * shares with an existing one. Never defaulted: an overlap is reported and
   * the apply refuses until the owner has said which correction governs.
   */
  acceptOverlap: z.boolean().optional(),
});
export type RestatementApplyInput = z.infer<typeof restatementApplySchema>;

export const restatementReverseSchema = z.object({
  restatementId: z.string().uuid(),
});
