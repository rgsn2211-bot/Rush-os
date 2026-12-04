import type {
  ReviewStatus,
  Purchase,
  WasteLogWithDetails,
} from "@/types/inventory";
import type { ComplimentaryLogWithSubmitter } from "@/types/pos";
import type { RegisterCashOut } from "@/types/register-cash-out";

/** Per-platform delivery sales/orders captured in a closing. */
export interface DeliveryClosingLine {
  platformId: string;
  platformName?: string;
  salesFils: number;
  orders: number;
}

/** A daily closing (EOD) — the official daily revenue + cash record. */
export interface DailyClosing {
  id: string;
  reportDate: string;
  totalOrders: number;
  discountFils: number;
  cashSalesFils: number;
  cashOrders: number;
  cardSalesFils: number;
  cardOrders: number;
  benefitpaySalesFils: number;
  benefitpayOrders: number;
  deliverySalesFils: number;
  /** cash + card + benefitpay + delivery. */
  grossSalesFils: number;
  /** Physical cash counted; null when the till was not counted. */
  cashCountedFils: number | null;
  cashExpectedFils: number;
  /** counted − expected; may be negative, null when nothing was counted. */
  cashVarianceFils: number | null;
  notes: string | null;
  status: ReviewStatus;
  createdBy: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DailyClosingWithSubmitter extends DailyClosing {
  submitterName: string | null;
}

/**
 * Everything the owner needs to review a day's closing in one place: the drawer
 * reconciliation (opening register cash + cash sales − cash that left the
 * register that day = expected, vs counted), plus the day's waste, complimentary
 * items, register cash-outs and cash purchases.
 */
export interface ClosingReviewDetails {
  closingId: string;
  reportDate: string;
  /** Register cash carried over from before this day. */
  openingRegisterFils: number;
  cashSalesFils: number;
  /** Cash that left the register this day (cash purchases + withdrawals). */
  cashOutTodayFils: number;
  /** Other register money-in that day, from the ledger. */
  otherInFils: number;
  /** Register money-out that day, from the ledger. */
  ledgerOutFils: number;
  /** Cash gone from the drawer that the ledger has not recorded yet. */
  unpostedOutFils: number;
  /** opening + cashSales + otherIn − ledgerOut − unpostedOut. */
  cashExpectedFils: number;
  /** Physical cash counted; null when the till was not counted. */
  cashCountedFils: number | null;
  /** counted − expected; null when nothing was counted. */
  cashVarianceFils: number | null;
  deliveryLines: DeliveryClosingLine[];
  waste: WasteLogWithDetails[];
  complimentary: ComplimentaryLogWithSubmitter[];
  cashOuts: RegisterCashOut[];
  cashPurchases: Purchase[];
}
