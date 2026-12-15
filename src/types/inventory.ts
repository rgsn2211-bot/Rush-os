/**
 * Domain types for Rush OS entities.
 *
 * These are the shapes the app code works with. They mirror the database schema
 * in supabase/migrations. The fully generated types live in src/types/database.ts
 * (via `npm run db:types`, read from the isolated dev cluster); these hand-written
 * domain types stay readable and stable for services and components to use.
 */

export type ExpiryMode = "required" | "optional" | "not_needed";
export type CostingMethod = "weighted_average" | "fixed";
export type ReviewStatus = "ordered" | "approved" | "needs_review" | "voided";
export type UserRole = "owner" | "worker" | "pos_manager";

export interface Supplier {
  id: string;
  name: string;
  leadTimeDays: number;
  notes: string | null;
  status: ReviewStatus;
  createdAt: string;
  updatedAt: string;
}

export interface InventoryItem {
  id: string;
  name: string;
  category: string | null;
  baseUnit: string;
  stockUnit: string;
  basePerStock: number;
  purchaseUnit: string;
  unitsPerPurchase: number;
  expiry: ExpiryMode;
  tracksOpen: boolean;
  shelfLifeDays: number | null;
  openLifeDays: number | null;
  minBaseQty: number;
  maxBaseQty: number | null;
  safetyDays: number;
  supplierId: string | null;
  stockBaseQty: number;
  /** Total value of stock on hand, in fils. Owner-only. */
  stockValueFils: number;
  /**
   * Last known weighted-average unit cost (fils per base unit, may be
   * fractional). Used to cost consumption past zero when stock goes negative.
   */
  lastUnitCostFils: number;
  defaultCostFils: number;
  costingMethod: CostingMethod;
  status: ReviewStatus;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** An owner-managed bucket for organizing products (Menu, Modifiers, ...). */
export interface ProductGroup {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface Product {
  id: string;
  name: string;
  category: string | null;
  priceFils: number;
  /** Stable POS "Id" used to map Sales-By-Item rows. */
  posItemId: number | null;
  /** Organizing group this product belongs to (null = Ungrouped). */
  groupId: string | null;
  /** Review state. 'voided' products are soft-deleted and never deduct stock. */
  status: ReviewStatus;
  /** The user who created it (null for pre-audit rows). */
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecipeIngredient {
  id: string;
  productId: string;
  inventoryItemId: string;
  qtyBase: number;
  createdAt: string;
}

export type PaidMethod = "cash" | "bank";

export interface Purchase {
  id: string;
  supplierId: string | null;
  /** When the order was placed (also the default receive/pay date). */
  purchasedOn: string;
  isPaid: boolean;
  paidMethod: PaidMethod | null;
  /** When the payment actually posted to the cash ledger. Null until paid. */
  paidOn: string | null;
  dueDate: string | null;
  totalFils: number;
  imagePath: string | null;
  /** ordered → needs_review → approved (stock lands on approved), or voided. */
  status: ReviewStatus;
  /** When stock landed (status became approved). Null until received. */
  receivedOn: string | null;
  /**
   * The moment the goods physically arrived, where someone recorded it.
   *
   * Distinct from every other time on this row: `purchasedOn` is the business
   * date the cost and the stock belong to, `receivedOn` is the day stock
   * landed, `createdAt` is when the row was typed. This one is the event
   * itself, and it exists for exactly one job — ordering this delivery against
   * a stock count dated the same day. Null means nobody recorded it, which is
   * the truth for every row predating the column and must never be replaced
   * with a convenient "now".
   */
  effectiveAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Cost-free view of a purchase — what workers see (incoming orders + receipts).
 * Never exposes money: no total, no unit costs, no paid method/date.
 */
export interface PurchaseOps {
  id: string;
  supplierId: string | null;
  purchasedOn: string;
  isPaid: boolean;
  dueDate: string | null;
  status: ReviewStatus;
  receivedOn: string | null;
  createdBy: string | null;
  createdAt: string;
}

/** Cost-free view of a purchase line — quantities only, no costs. */
export interface PurchaseItemOps {
  id: string;
  purchaseId: string;
  inventoryItemId: string;
  purchaseQty: number;
  baseQty: number;
  expiryDate: string | null;
  createdAt: string;
}

export interface PurchaseItem {
  id: string;
  purchaseId: string;
  inventoryItemId: string;
  purchaseQty: number;
  baseQty: number;
  unitCostFils: number;
  lineTotalFils: number;
  /** Expiry date of this received lot (items with expiry tracking). */
  expiryDate: string | null;
  createdAt: string;
}

/** Cost-free view of an inventory item — what workers see. */
export interface InventoryItemOps {
  id: string;
  name: string;
  category: string | null;
  baseUnit: string;
  stockUnit: string;
  basePerStock: number;
  purchaseUnit: string;
  unitsPerPurchase: number;
  expiry: ExpiryMode;
  tracksOpen: boolean;
  shelfLifeDays: number | null;
  openLifeDays: number | null;
  minBaseQty: number;
  maxBaseQty: number | null;
  safetyDays: number;
  supplierId: string | null;
  stockBaseQty: number;
  status: ReviewStatus;
  /** The user who created it (null for pre-audit rows). */
  createdBy: string | null;
  createdAt: string;
}

export interface Profile {
  id: string;
  role: UserRole;
  displayName: string | null;
  createdAt: string;
}

export interface PurchaseWithSubmitter extends Purchase {
  submitterName: string | null;
}

export type PurchaseMode = "supplier_delivery" | "cash_purchase";

/** A worker-logged waste entry (spoiled / damaged / expired stock). */
export interface WasteLog {
  id: string;
  inventoryItemId: string;
  /** Amount wasted, in the item's base unit. */
  baseQty: number;
  /** Loss value in fils. Set when the owner approves (0 until then). */
  valueFils: number;
  /**
   * What was actually consumed from stock at approval, in base units. Null
   * until approved (and on rows approved before this was recorded).
   */
  consumedBaseQty: number | null;
  reason: string;
  notes: string | null;
  occurredAt: string;
  /** The business date this loss is reported on (see InventoryCount). */
  effectiveOn: string | null;
  status: ReviewStatus;
  createdBy: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A waste entry enriched with item + submitter details for display. */
export interface WasteLogWithDetails extends WasteLog {
  itemName: string | null;
  stockUnit: string | null;
  basePerStock: number;
  submitterName: string | null;
}

/**
 * A physical stock-count session. A worker counts the shelf and submits one
 * session (header) with many lines (one per item counted). The owner reviews
 * the variances and, on approval, reconciles each item's stock.
 */
export interface InventoryCount {
  id: string;
  notes: string | null;
  countedAt: string;
  /**
   * The business date this count's shrinkage is reported on. Independent of
   * when it was counted or approved, so a count of last month's shelves can
   * book its loss to last month. Null only on rows predating the column.
   */
  effectiveOn: string | null;
  /**
   * The moment the shelves were actually counted, where somebody recorded it.
   *
   * Distinct from all three timestamps beside it: `countedAt` is when the
   * worker pressed submit, `createdAt` when the row was written, `reviewedAt`
   * when the owner approved. None of those is when the counting happened, and
   * a count submitted an hour after the shelves were walked would be ordered
   * wrongly against a delivery that landed in between.
   *
   * Null means nobody recorded it — true for every count predating migration
   * 20260820 — and is never guessed at. It is used only to order this count
   * against deliveries dated the same day; the business date is `effectiveOn`.
   */
  effectiveAt: string | null;
  status: ReviewStatus;
  createdBy: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One counted item within a session. All quantities are in base units. */
export interface InventoryCountItem {
  id: string;
  countId: string;
  inventoryItemId: string;
  /** System on-hand snapshotted when the worker submitted, in base units. */
  expectedBaseQty: number;
  /** What was physically counted, in base units. */
  countedBaseQty: number;
  /** countedBaseQty - expectedBaseQty (signed), in base units. */
  varianceBaseQty: number;
  /** Value change in fils (signed). Set on approval; 0 until then. */
  valueFils: number;
  /**
   * Set when the owner excluded this line from reports. Its usage-ledger rows
   * are deleted, so no report counts it, but the line is kept so the override
   * stays visible and can be restored.
   */
  excludedAt: string | null;
  excludedBy: string | null;
  /** Whether the line's stock adjustment was kept (true) or reverted (false). */
  excludedKeptStock: boolean | null;
  createdAt: string;
}

/** A count line enriched with item details, for the owner variance table. */
export interface InventoryCountItemWithDetails extends InventoryCountItem {
  itemName: string | null;
  stockUnit: string | null;
  basePerStock: number;
}

/**
 * What moved an item's stock, for `inventory_cost_history`.
 *
 * Wider than `InventoryUsageSource`, which only covers consumption: cost
 * history also records stock arriving and purchases being taken back, because
 * those are what move the weighted average.
 */
export type CostHistorySource =
  | "purchase"
  | "purchase_reverse"
  | "count"
  | "waste"
  | "pos_import"
  | "opening";

/**
 * One stock movement and the position it left behind — the audit trail behind
 * an item's weighted-average cost.
 *
 * `qtyAfter` / `valueAfter` / `avgAfter` are null only on rows backfilled from
 * before this ledger existed, where the running position is not reconstructible
 * (counts revalued stock in place without recording what they wrote). The
 * breakdown panel labels those "pre-history" rather than computing a figure
 * nobody can verify.
 */
export interface InventoryCostHistory {
  id: string;
  /** Insertion order — the order the movements were applied, and the chain's order. */
  seq: number;
  inventoryItemId: string;
  /** Business date of the movement (count/waste effective date, POS report date). */
  occurredOn: string;
  sourceType: CostHistorySource;
  sourceId: string | null;
  /** Signed: positive = stock in, negative = stock out. */
  qtyDelta: number;
  valueDeltaFils: number;
  qtyAfter: number | null;
  valueAfterFils: number | null;
  /** Weighted average after the movement, fils per base unit (may be fractional). */
  avgAfterFils: number | null;
  /** Per-purchase-unit cost as entered. Purchases only. */
  unitCostFils: number | null;
  note: string | null;
  createdAt: string;
}

export type InventoryUsageSource = "pos_import" | "waste" | "count";

/**
 * One row of the inventory usage ledger — a single stock consumption event
 * with its cost, preserving which product (and product group) drove it.
 * Owner + POS Manager only; workers never read cost data.
 */
/** Where a restatement stands. Nothing stores 'preview' — see the migration. */
export type RestatementStatus = "preview" | "applied" | "reversed";

/**
 * One retroactive re-costing of one item over one period.
 *
 * Reversible, and composable with others: `originalCogsFils` on each usage row
 * is written once and never overwritten, so any number of corrections can
 * overlap and a full reversal always returns to what the consumption actually
 * cost.
 */
export interface CostRestatement {
  id: string;
  /** Priority: the highest-seq applied restatement covering a row wins. */
  seq: number;
  inventoryItemId: string;
  fromMethod: CostingMethod;
  toMethod: CostingMethod;
  /** Rates may be fractional fils — they are per base unit, not amounts. */
  oldRateFils: number;
  newRateFils: number;
  periodFrom: string;
  periodTo: string;
  status: RestatementStatus;
  /** Whether applying also switched the item to fixed costing at this rate. */
  setItemFixed: boolean;
  prevMethod: CostingMethod | null;
  prevDefaultCostFils: number | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  appliedAt: string | null;
  reversedAt: string | null;
}

export interface InventoryUsage {
  id: string;
  /** Business date of the consumption (POS report date; today for waste/counts). */
  occurredOn: string;
  sourceType: InventoryUsageSource;
  sourceId: string;
  inventoryItemId: string;
  /** Product that drove a POS deduction; null for waste/counts/legacy rows. */
  productId: string | null;
  productGroupId: string | null;
  /** Group name snapshotted at deduction time (survives rename/delete). */
  productGroupName: string | null;
  /** Positive = consumed (COGS); negative = restored (count overage). */
  qtyBase: number;
  cogsFils: number;
  /**
   * What it cost when it happened, preserved by the first restatement to touch
   * the row and never overwritten. Null = never restated.
   */
  originalCogsFils: number | null;
  /**
   * What it costs now. Null = nothing restates it. Reports must read
   * `effectiveCogsFils`, never `cogsFils` directly.
   */
  restatedCogsFils: number | null;
  /** Which restatement currently owns the row's cost. */
  restatementId: string | null;
  /** How the stock left: a sale, legitimate use, waste, shrinkage or overage. */
  usageClass: UsageClass;
  /** Set when this row was split off another by a partial reclassification. */
  reclassifiedFromId: string | null;
  reclassNote: string | null;
  reclassifiedBy: string | null;
  reclassifiedAt: string | null;
  createdAt: string;
}

/**
 * How consumed stock is accounted for. `sold` and `used` are legitimate
 * consumption; `wasted` and `shrinkage` are losses; `overage` is stock found
 * at a count (negative cost, not consumption at all).
 *
 * The owner can move a `wasted` or `shrinkage` row to `used` or `sold` when
 * the "loss" was really ordinary consumption the POS could not see — napkins,
 * cleaning supplies, an unmapped POS button.
 */
export type UsageClass = "sold" | "used" | "wasted" | "shrinkage" | "overage";

/** The classes that represent a real loss (what the Losses report totals). */
export const LOSS_CLASSES: UsageClass[] = ["wasted", "shrinkage"];

/** A session plus its enriched lines and submitter, for the detail view. */
export interface InventoryCountWithItems extends InventoryCount {
  items: InventoryCountItemWithDetails[];
  submitterName: string | null;
}

/** A session summary for the owner list (counts + net value, no line detail). */
export interface InventoryCountSummary extends InventoryCount {
  submitterName: string | null;
  itemCount: number;
  /** Net value change across all lines in fils (signed). 0 until approved. */
  netValueFils: number;
}
