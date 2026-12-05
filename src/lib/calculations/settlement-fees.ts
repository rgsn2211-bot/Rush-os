import type { LedgerChannel } from "@/types/money";

/**
 * What kind of charge a recorded fee is.
 *
 * Before these existed the only shape a platform charge could take was "a
 * percentage of each order plus a fixed fee per order", so a flat monthly
 * subscription, a marketing fee and a merchant-funded discount were all
 * recorded as delivery "commission" — and the P&L excludes every recorded
 * delivery commission entry, because the per-order commission is already
 * accrued at EOD and counting both would double it. The result: 236,392 fils of
 * recorded Talabat and Beanz charges reduced profit by nothing.
 */
export type FeeKind =
  | "order_commission"
  | "subscription"
  | "processing"
  | "marketing"
  | "promo_funded"
  | "other";

export const FEE_KINDS: FeeKind[] = [
  "order_commission",
  "subscription",
  "processing",
  "marketing",
  "promo_funded",
  "other",
];

export const FEE_KIND_LABELS: Record<FeeKind, string> = {
  order_commission: "Commission on orders",
  subscription: "Monthly subscription",
  processing: "Payment processing",
  marketing: "Marketing / promotion",
  promo_funded: "Discount you funded",
  other: "Other charge",
};

export const FEE_KIND_HINTS: Record<FeeKind, string> = {
  order_commission:
    "The platform's cut of each order. Already counted from your rates at end-of-day, so recording it here is for reconciling against their statement — it does not reduce profit a second time.",
  subscription: "A flat charge for the period, like Talabat's monthly fee.",
  processing: "A charge for taking the payment, on top of commission.",
  marketing: "Ads, promoted listings, campaign fees.",
  promo_funded:
    "A discount the platform gave the customer and billed to you, rather than funding itself.",
  other: "Anything else they deducted.",
};

/**
 * Which kinds a channel can be charged.
 *
 * Card and BenefitPay are payment rails: they take a processing cut, not a
 * subscription or a marketing fee.
 */
export const FEE_KINDS_FOR_CHANNEL: Record<LedgerChannel, FeeKind[]> = {
  card: ["processing", "other"],
  benefitpay: ["processing", "other"],
  delivery: [
    "order_commission",
    "subscription",
    "processing",
    "marketing",
    "promo_funded",
    "other",
  ],
};

/**
 * Does this recorded fee reduce profit?
 *
 * Every kind does, except a per-order commission on a delivery platform, where
 * the accrual computed from the platform's rate at end-of-day already carries
 * the same money. That is the one place a recorded fee and an accrued fee mean
 * the same thing, and the only place one must be dropped.
 *
 * The rule used to be about the CHANNEL — every delivery entry was excluded —
 * which is why a subscription recorded against Talabat vanished from the P&L.
 */
export function feeReachesPl(
  channel: LedgerChannel,
  kind: FeeKind | null,
): boolean {
  if (kind === null) return false;
  return !(channel === "delivery" && kind === "order_commission");
}

export type InvoiceStatus = "pending" | "partial" | "settled";

/**
 * How much of an invoice has been accounted for.
 *
 * Derived from the fee entries pointing at the invoice, never stored. A stored
 * status is a second copy of a sum, and one that disagrees with its own lines
 * is worse than no status at all.
 */
export function invoiceStatus(
  totalFils: number,
  recordedFils: number,
): InvoiceStatus {
  if (recordedFils <= 0) return "pending";
  if (recordedFils >= totalFils) return "settled";
  return "partial";
}
