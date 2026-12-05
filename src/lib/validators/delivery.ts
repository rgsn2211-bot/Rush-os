import { z } from "zod";

/** Commission percent (0–100) entered by the owner; stored as basis points. */
const commissionPct = z
  .number()
  .min(0, "Cannot be negative")
  .max(100, "Cannot exceed 100%");

const feeBhd = z.number().min(0, "Cannot be negative");

export const deliveryPlatformCreateSchema = z.object({
  name: z.string().trim().min(1, "Name required"),
  commissionPct,
  fixedFeeBhd: feeBhd,
  active: z.boolean().default(true),
});
export type DeliveryPlatformCreateInput = z.infer<
  typeof deliveryPlatformCreateSchema
>;

export const deliveryPlatformUpdateSchema = deliveryPlatformCreateSchema
  .partial()
  .extend({ sortOrder: z.number().int().min(0).optional() });
export type DeliveryPlatformUpdateInput = z.infer<
  typeof deliveryPlatformUpdateSchema
>;

/** Record a rate change, effective from a date. */
export const deliveryRateCreateSchema = z.object({
  platformId: z.string().uuid(),
  effectiveFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the date this rate starts"),
  commissionPct: z
    .number()
    .min(0, "Commission cannot be negative")
    .max(100, "Commission cannot exceed 100%"),
  fixedFeeBhd: z.number().min(0, "Fee cannot be negative"),
  note: z.string().trim().max(500).optional(),
});
export type DeliveryRateCreateInput = z.infer<typeof deliveryRateCreateSchema>;

/** Re-accrue a platform's commission over a period from its rate history. */
export const deliveryRecomputeSchema = z
  .object({
    platformId: z.string().uuid(),
    periodFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a start date"),
    periodTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick an end date"),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.periodTo >= v.periodFrom, {
    message: "The end date must be on or after the start date",
    path: ["periodTo"],
  });
export type DeliveryRecomputeInput = z.infer<typeof deliveryRecomputeSchema>;
