import { z } from "zod";

/**
 * Zod validators for Phase 1 inputs. These run at the API boundary (and can be
 * reused by forms) so no invalid data reaches the services or the database.
 * Money fields are integer fils; quantities are positive numbers.
 */

const fils = z.number().int().nonnegative();
/**
 * A per-unit cost RATE, in fils. Deliberately NOT an integer: one purchase or
 * base unit routinely costs a fraction of a fil (lids at 0.00533 BHD/pc = 5.33
 * fils/pc, milk at 0.00054 BHD/ml = 0.54 fils/ml), and rounding that to a whole
 * fil is a large relative error. Money AMOUNTS — line totals, register cash,
 * stock value — still use `fils` and stay integers.
 */
const filsRate = z.number().nonnegative();
const positive = z.number().positive();

export const expiryModeSchema = z.enum(["required", "optional", "not_needed"]);

export const supplierCreateSchema = z.object({
  name: z.string().trim().min(1, "Supplier name is required"),
  leadTimeDays: z.number().int().nonnegative().default(0),
  notes: z.string().trim().optional(),
});
export type SupplierCreateInput = z.infer<typeof supplierCreateSchema>;

export const costingMethodSchema = z.enum(["weighted_average", "fixed"]);

export const inventoryItemCreateSchema = z.object({
  name: z.string().trim().min(1, "Item name is required"),
  category: z.string().trim().optional(),
  baseUnit: z.string().trim().min(1, "Base unit is required"),
  stockUnit: z.string().trim().min(1, "Stock unit is required"),
  basePerStock: positive.default(1),
  purchaseUnit: z.string().trim().min(1, "Purchase unit is required"),
  unitsPerPurchase: positive,
  expiry: expiryModeSchema.default("not_needed"),
  tracksOpen: z.boolean().default(false),
  shelfLifeDays: z.number().int().nonnegative().optional(),
  openLifeDays: z.number().int().nonnegative().optional(),
  minBaseQty: z.number().nonnegative().default(0),
  maxBaseQty: z.number().nonnegative().optional(),
  safetyDays: z.number().int().nonnegative().default(0),
  supplierId: z.string().uuid().optional(),
  // A per-base-unit cost RATE, not a money amount: for cheap items one base
  // unit (ml, g) can cost a fraction of a fil, so fractional values are valid.
  defaultCostFils: z.number().nonnegative().default(0),
  costingMethod: costingMethodSchema.default("weighted_average"),
});
export type InventoryItemCreateInput = z.infer<
  typeof inventoryItemCreateSchema
>;

export const recipeIngredientSchema = z.object({
  inventoryItemId: z.string().uuid(),
  qtyBase: positive,
});

export const productCreateSchema = z.object({
  name: z.string().trim().min(1, "Product name is required"),
  category: z.string().trim().optional(),
  priceFils: fils,
  posItemId: z.number().int().positive().optional(),
  groupId: z.string().uuid().nullable().optional(),
  recipe: z.array(recipeIngredientSchema).default([]),
});
export type ProductCreateInput = z.infer<typeof productCreateSchema>;

export const productGroupCreateSchema = z.object({
  name: z.string().trim().min(1, "Group name is required"),
  sortOrder: z.number().int().nonnegative().optional(),
});
export type ProductGroupCreateInput = z.infer<typeof productGroupCreateSchema>;

export const purchaseItemSchema = z.object({
  inventoryItemId: z.string().uuid(),
  purchaseQty: positive, // in purchase units
  unitCostFils: filsRate, // per purchase unit (may be a fraction of a fil)
  expiryDate: z.string().date().optional(),
});

export const purchaseCreateSchema = z.object({
  supplierId: z.string().uuid().optional(),
  purchasedOn: z.string().date().optional(),
  isPaid: z.boolean().default(false),
  paidMethod: z.enum(["cash", "bank"]).optional(),
  dueDate: z.string().date().optional(),
  /** Business date the delivery arrived (see `purchaseApproveSchema`). */
  effectiveOn: z.string().date().optional(),
  items: z.array(purchaseItemSchema).min(1, "Add at least one item"),
});
export type PurchaseCreateInput = z.infer<typeof purchaseCreateSchema>;

export const workerPurchaseItemSchema = z.object({
  inventoryItemId: z.string().uuid(),
  purchaseQty: positive,
  unitCostFils: filsRate.default(0),
  expiryDate: z.string().date().optional(),
});

export const workerPurchaseCreateSchema = z.object({
  supplierId: z.string().uuid().optional(),
  purchasedOn: z.string().date().optional(),
  isPaid: z.boolean().default(false),
  mode: z.enum(["supplier_delivery", "cash_purchase"]),
  items: z.array(workerPurchaseItemSchema).min(1, "Add at least one item"),
});
export type WorkerPurchaseCreateInput = z.infer<
  typeof workerPurchaseCreateSchema
>;

/**
 * Owner-triggered re-cost of one item's history.
 *
 * `force` reaches past RECOST_MAX_LOOKBACK_DAYS. Only the owner's explicit
 * action may set it — automatic triggers must never rewrite that much history
 * as a side effect.
 */
export const recostRequestSchema = z.object({
  fromDate: z.string().date(),
  force: z.boolean().default(false),
});
export type RecostRequestInput = z.infer<typeof recostRequestSchema>;

/**
 * A manual correction to a period's cost of goods.
 *
 * `amountFils` is a money AMOUNT, so it stays an integer fil — and it is
 * signed, because an adjustment can correct in either direction. Zero is
 * rejected: an adjustment that changes nothing is a mistake, not an entry.
 */
export const cogsAdjustmentSchema = z.object({
  effectiveOn: z.string().date().optional(),
  amountFils: z
    .number()
    .int()
    .refine((n) => n !== 0, "Enter an amount"),
  inventoryItemId: z.string().uuid().optional(),
  reason: z.string().trim().min(1, "Say what this is for"),
  note: z.string().trim().optional(),
});
export type CogsAdjustmentInput = z.infer<typeof cogsAdjustmentSchema>;

export const purchaseApproveItemSchema = z.object({
  purchaseItemId: z.string().uuid(),
  unitCostFils: filsRate,
});

export const purchaseApproveSchema = z.object({
  items: z
    .array(purchaseApproveItemSchema)
    .min(1, "Cost entries are required"),
  /**
   * The business date the delivery actually arrived. Approving late without
   * this books the stock on the approval day, so every sale in between is
   * costed as if the goods were not yet on the shelf.
   */
  effectiveOn: z.string().date().optional(),
});
export type PurchaseApproveInput = z.infer<typeof purchaseApproveSchema>;

/**
 * Placing an order (owner OR worker): expected qty and optional expected cost.
 * Touches no stock and no cash — it becomes status 'ordered'. Payment is never
 * set here.
 */
export const purchaseOrderItemSchema = z.object({
  inventoryItemId: z.string().uuid(),
  purchaseQty: positive,
  unitCostFils: filsRate.default(0),
  expiryDate: z.string().date().optional(),
});

export const purchaseOrderCreateSchema = z.object({
  supplierId: z.string().uuid().optional(),
  purchasedOn: z.string().date().optional(),
  items: z.array(purchaseOrderItemSchema).min(1, "Add at least one item"),
});
export type PurchaseOrderCreateInput = z.infer<typeof purchaseOrderCreateSchema>;

/**
 * Receiving an order (all-or-nothing): the actual quantity that arrived
 * overwrites the draft. Owner receipts carry the final unit cost and
 * auto-approve; worker receipts omit cost and go to Owner Review.
 */
export const purchaseReceiveItemSchema = z.object({
  purchaseItemId: z.string().uuid(),
  purchaseQty: positive,
  unitCostFils: filsRate.optional(),
  expiryDate: z.string().date().optional(),
});

export const purchaseReceiveSchema = z.object({
  items: z.array(purchaseReceiveItemSchema).min(1, "Add at least one item"),
  /** Business date the delivery arrived (see `purchaseApproveSchema`). */
  effectiveOn: z.string().date().optional(),
});
export type PurchaseReceiveInput = z.infer<typeof purchaseReceiveSchema>;
