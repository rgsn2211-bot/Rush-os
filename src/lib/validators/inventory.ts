import { z } from "zod";
import { effectiveAt, refineEffectiveAt } from "./effective-at";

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

const inventoryItemFields = {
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
};

export const sameUnitConversionMessage =
  "The storage unit and the recipe unit are both the same word, so one cannot be several of the other. Either set the conversion to 1, or name the storage unit for what you actually count — a box, a pack, a bottle.";

/**
 * "1 pc = 100 pc" is not a conversion, it is a mislabelled unit.
 *
 * Two production items were configured that way: Black Gloves at 1 pc = 100 pc
 * and Cookies Bag at 1 pc = 1000 pc. The owner meant "1 box of 100" and "1 pack
 * of 1000", but both unit boxes said `pc`, so every screen told the worker to
 * count in `pc` while the number was read as boxes. Counting 200 gloves then
 * recorded 20,000 — exactly the "large unexplained jump" in the audit.
 *
 * Unlike the free-of-charge guard there is no confirmation to offer, because
 * there is no reading under which this is true. It is refused outright, and the
 * message names the fix.
 */
const unitsGuard = (
  item: { baseUnit?: string; stockUnit?: string; basePerStock?: number },
  ctx: z.RefinementCtx,
) => {
  const { baseUnit, stockUnit, basePerStock } = item;
  if (baseUnit === undefined || stockUnit === undefined) return;
  if (basePerStock === undefined || basePerStock === 1) return;
  if (baseUnit.trim().toLowerCase() !== stockUnit.trim().toLowerCase()) return;

  ctx.addIssue({
    code: "custom",
    path: ["basePerStock"],
    message: sameUnitConversionMessage,
  });
};

export const inventoryItemCreateSchema = z
  .object(inventoryItemFields)
  .superRefine(unitsGuard);
export type InventoryItemCreateInput = z.infer<
  typeof inventoryItemCreateSchema
>;

/**
 * An owner edit. Every field optional, but the unit guard still applies to
 * whatever the payload carries — the item form submits all three unit fields
 * together, so a mislabelled unit cannot be saved from there either.
 */
export const inventoryItemUpdateSchema = z
  .object(inventoryItemFields)
  .partial()
  .superRefine(unitsGuard);
export type InventoryItemUpdateInput = z.infer<
  typeof inventoryItemUpdateSchema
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

/**
 * A received line must carry a cost, unless the goods really were free.
 *
 * Three purchases sat pending at zero cost — 11,400 ml of fresh milk, 5,000 ml
 * of cream, 4,000 ml of ice cream, all at 0 — and approving them would have
 * added 20,400 units at no value and dragged the weighted average of the
 * second-largest COGS item towards zero, mis-costing every later sale. They are
 * data-entry omissions, not gifts.
 *
 * But free stock does exist: a supplier replacing spoiled milk, a roaster's
 * samples. Refusing every zero would push that into a fake 0.001, or into not
 * recording the stock at all. So a zero is allowed only when it is stated
 * outright. After that, a zero cost on an approved line is one the owner
 * confirmed, which is what the cost-history view in B3-3 needs to know.
 */
export const freeOfChargeMessage =
  "Enter the cost, or tick 'received free of charge' if it really was free.";

const receivedLine = {
  inventoryItemId: z.string().uuid(),
  purchaseQty: positive, // in purchase units
  unitCostFils: filsRate, // per purchase unit (may be a fraction of a fil)
  /**
   * The cost is zero on purpose: a sample, a gift, a supplier replacement.
   *
   * Optional, and not stored: it exists to make a zero deliberate at the moment
   * it is entered. Nothing downstream reads it, because once this guard is in
   * place a zero cost on an approved line already means the owner confirmed one.
   */
  freeOfCharge: z.boolean().optional(),
  expiryDate: z.string().date().optional(),
};

/** Zero cost needs the flag; a cost and the flag together contradict. */
const costedLine = (
  line: { unitCostFils: number; freeOfCharge?: boolean },
  ctx: z.RefinementCtx,
) => {
  if (line.unitCostFils === 0 && !line.freeOfCharge) {
    ctx.addIssue({
      code: "custom",
      path: ["unitCostFils"],
      message: freeOfChargeMessage,
    });
  }
  if (line.unitCostFils > 0 && line.freeOfCharge) {
    ctx.addIssue({
      code: "custom",
      path: ["freeOfCharge"],
      message: "It cannot be free and cost something. Clear one of the two.",
    });
  }
};

export const purchaseItemSchema = z
  .object(receivedLine)
  .superRefine(costedLine);

export const purchaseCreateSchema = z
  .object({
    supplierId: z.string().uuid().optional(),
    purchasedOn: z.string().date().optional(),
    isPaid: z.boolean().default(false),
    paidMethod: z.enum(["cash", "bank"]).optional(),
    /**
     * When the money actually left the account. Its own fact, like an expense's
     * `paid_on`: without it an edit that marks a purchase paid dates the cash to
     * the day the goods arrived, which is how 865.000 BHD of November payments
     * ended up in August and September periods before B2-5.
     */
    paidOn: z.string().date().optional(),
    dueDate: z.string().date().optional(),
    /**
     * The moment the goods physically arrived, where someone recorded it.
     *
     * Only ever used to order this delivery against a stock count dated the same
     * day. Which day the stock lands on is still `purchasedOn` — this never
     * moves a quantity, a value or a period.
     *
     * Absent leaves a recorded moment — or a historical unknown — alone, so
     * correcting a supplier or a price does not hand an old delivery the time it
     * was edited. An explicit `null` erases a time known to be wrong.
     */
    effectiveAt: effectiveAt.nullable().optional(),
    items: z.array(purchaseItemSchema).min(1, "Add at least one item"),  })
  .superRefine(refineEffectiveAt("purchasedOn", "delivery"));
export type PurchaseCreateInput = z.infer<typeof purchaseCreateSchema>;

export const workerPurchaseItemSchema = z.object({
  inventoryItemId: z.string().uuid(),
  purchaseQty: positive,
  unitCostFils: filsRate.default(0),
  expiryDate: z.string().date().optional(),
});

export const workerPurchaseCreateSchema = z
  .object({
    supplierId: z.string().uuid().optional(),
    purchasedOn: z.string().date().optional(),
    isPaid: z.boolean().default(false),
    mode: z.enum(["supplier_delivery", "cash_purchase"]),
    /**
     * The moment the goods physically arrived, where someone recorded it.
     *
     * Only ever used to order this delivery against a stock count dated the same
     * day. Which day the stock lands on is still `purchasedOn` — this never
     * moves a quantity, a value or a period.
     */
    effectiveAt: effectiveAt.optional(),
    items: z.array(workerPurchaseItemSchema).min(1, "Add at least one item"),  })
  .superRefine(refineEffectiveAt("purchasedOn", "delivery"));
export type WorkerPurchaseCreateInput = z.infer<
  typeof workerPurchaseCreateSchema
>;

export const purchaseApproveItemSchema = z
  .object({
    purchaseItemId: z.string().uuid(),
    unitCostFils: filsRate,
    freeOfCharge: z.boolean().optional(),
  })
  // Approval is where the three zero-cost receipts would have landed: this is
  // the moment stock gets its value, so the guard matters most here.
  .superRefine(costedLine);

export const purchaseApproveSchema = z.object({
  items: z
    .array(purchaseApproveItemSchema)
    .min(1, "Cost entries are required"),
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
  /**
   * Omitted keeps the order's draft cost, so zero cannot be refused here — the
   * resolved figure is only known once the draft is read. An owner receipt
   * auto-approves and lands stock, so `receivePurchaseByOwner` applies the same
   * rule in the service, where it can see both.
   */
  unitCostFils: filsRate.optional(),
  freeOfCharge: z.boolean().optional(),
  expiryDate: z.string().date().optional(),
});

export const purchaseReceiveSchema = z
  .object({
    /**
     * When the order actually arrived. Receiving an order has always dated the
     * stock to `today()`, on the reasoning that the person is taking the
     * delivery as they type — true for a receipt entered at the door, wrong for
     * one entered days later, and the comment in `receivePurchaseByOwner` named
     * this field as the fix. Omitted, the old behaviour stands exactly.
     */
    receivedOn: z.string().date().optional(),
    /**
     * The moment the goods physically arrived, where someone recorded it.
     *
     * Only ever used to order this delivery against a stock count dated the same
     * day. Which day the stock lands on is still `purchasedOn` — this never
     * moves a quantity, a value or a period.
     */
    effectiveAt: effectiveAt.optional(),
    items: z.array(purchaseReceiveItemSchema).min(1, "Add at least one item"),
  })
  .superRefine(refineEffectiveAt("receivedOn", "delivery"));
export type PurchaseReceiveInput = z.infer<typeof purchaseReceiveSchema>;
