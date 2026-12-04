import { z } from "zod";

const moneyBhd = z.number().min(0, "Cannot be negative");
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date");

export const expenseCreateSchema = z.object({
  /** The P&L period. */
  recognisedOn: dateStr,
  /** Optional: when it falls due, for payables ageing. */
  dueOn: dateStr.optional(),
  /**
   * When the money actually moved. Omitted or null, the expense is unpaid and
   * posts no cash movement. The form defaults it to the recognition date, which
   * is right for a receipt paid on the spot.
   */
  paidOn: dateStr.nullish(),
  method: z.string().min(1),
  note: z.string().trim().optional(),
  lines: z
    .array(
      z.object({
        category: z.string().min(1, "Category required"),
        amountBhd: z.number().positive("Amount must be greater than 0"),
        description: z.string().trim().optional(),
      }),
    )
    .min(1, "Add at least one expense line"),
});
export type ExpenseCreateInput = z.infer<typeof expenseCreateSchema>;

/**
 * Editing an expense. Same shape as creating one: the owner corrects the whole
 * receipt, so lines are replaced rather than patched line by line.
 *
 * Changing `method` is the important case — it moves the money between the
 * register and the bank automatically, which is the correction that was
 * impossible before this existed.
 */
export const expenseUpdateSchema = expenseCreateSchema;
export type ExpenseUpdateInput = z.infer<typeof expenseUpdateSchema>;

export const recurringCostCreateSchema = z.object({
  name: z.string().min(1, "Name required"),
  costType: z.string().min(1),
  amountBhd: moneyBhd.refine((v) => v > 0, "Amount required"),
  frequency: z.enum(["Monthly", "Weekly", "On invoice", "One-time"]),
  nextDueDate: dateStr,
  defaultMethod: z.string().min(1),
});
export type RecurringCostCreateInput = z.infer<
  typeof recurringCostCreateSchema
>;

/**
 * Mark a recurring cost paid, optionally covering several upcoming periods at
 * once (rent paid a quarter ahead, etc.). N periods deduct N × amount now and
 * advance the next due date by N steps. Only Weekly/Monthly can exceed 1.
 */
export const recurringPaySchema = z.object({
  periods: z.number().int().min(1).max(60).default(1),
  /**
   * How it was paid this time. Omitted, the cost's own `defaultMethod` is used.
   * The payment and the plan are separate facts: paying one month's rent in cash
   * should not silently rewrite the plan, and the plan should not silently route
   * the cash.
   */
  method: z.string().min(1).optional(),
});
export type RecurringPayInput = z.infer<typeof recurringPaySchema>;

/** Owner-only payment of a purchase (payable, prepay, or one-shot). */
export const purchasePaySchema = z.object({
  paidMethod: z.enum(["cash", "bank"]),
  paidOn: dateStr.optional(),
});
export type PurchasePayInput = z.infer<typeof purchasePaySchema>;

export const settlementCreateSchema = z.object({
  channel: z.enum(["card", "benefitpay", "delivery"]),
  platform: z.string().trim().optional(),
  periodLabel: z.string().min(1, "Period required"),
  expectedBhd: moneyBhd.refine((v) => v > 0, "Expected amount required"),
  feeBhd: moneyBhd.optional(),
  note: z.string().trim().optional(),
});
export type SettlementCreateInput = z.infer<typeof settlementCreateSchema>;

export const settlementConfirmSchema = z.object({
  actualBhd: moneyBhd,
  feeBhd: moneyBhd.optional(),
  receivedOn: dateStr,
});
export type SettlementConfirmInput = z.infer<typeof settlementConfirmSchema>;

export const settlementReconcileSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, "Select at least one settlement"),
  receivedTotalBhd: moneyBhd,
  receivedOn: dateStr,
});
export type SettlementReconcileInput = z.infer<
  typeof settlementReconcileSchema
>;

/** Record a settlement payout received — amount + date received only. */
export const settlementPayoutSchema = z.object({
  channel: z.enum(["card", "delivery", "benefitpay"]),
  platform: z.string().trim().min(1).optional(),
  amountBhd: moneyBhd.refine((v) => v > 0, "Amount must be greater than 0"),
  receivedOn: dateStr,
  note: z.string().trim().optional(),
});
export type SettlementPayoutInput = z.infer<typeof settlementPayoutSchema>;

/** Record commission kept by the provider over a date range. */
export const settlementCommissionSchema = z
  .object({
    channel: z.enum(["card", "delivery", "benefitpay"]),
    platform: z.string().trim().min(1).optional(),
    amountBhd: moneyBhd.refine((v) => v > 0, "Amount must be greater than 0"),
    periodFrom: dateStr,
    periodTo: dateStr,
    feeType: z.string().trim().optional(),
    note: z.string().trim().optional(),
  })
  .refine((v) => v.periodTo >= v.periodFrom, {
    message: "End date must be on or after the start date",
    path: ["periodTo"],
  });
export type SettlementCommissionInput = z.infer<
  typeof settlementCommissionSchema
>;

export const cashMovementCreateSchema = z.object({
  direction: z.enum(["in", "out"]),
  reason: z.string().min(1, "Reason required"),
  amountBhd: moneyBhd.refine((v) => v > 0, "Amount must be greater than 0"),
  method: z.string().min(1),
  occurredOn: dateStr,
  affectsPl: z.boolean().default(false),
  account: z.enum(["register", "bank"]).default("register"),
  note: z.string().trim().optional(),
});
export type CashMovementCreateInput = z.infer<typeof cashMovementCreateSchema>;

export const cashTransferSchema = z.object({
  amountBhd: moneyBhd.refine((v) => v > 0, "Amount must be greater than 0"),
  occurredOn: dateStr,
  note: z.string().trim().optional(),
});
export type CashTransferInput = z.infer<typeof cashTransferSchema>;

/**
 * Owner reconciles an account to what was physically counted. The expected
 * balance is recomputed server-side at confirm time — only the counted actual
 * comes from the client.
 */
export const balanceAdjustmentSchema = z.object({
  account: z.enum(["register", "bank"]),
  actualBhd: moneyBhd,
  occurredOn: dateStr,
  affectsPl: z.boolean().default(true),
  note: z.string().trim().optional(),
});
export type BalanceAdjustmentInput = z.infer<typeof balanceAdjustmentSchema>;
