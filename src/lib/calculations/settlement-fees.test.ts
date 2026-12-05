import { describe, it, expect } from "vitest";
import type { LedgerChannel } from "@/types/money";
import type { FeeKind } from "./settlement-fees";
import {
  feeReachesPl,
  invoiceStatus,
  FEE_KINDS,
  FEE_KINDS_FOR_CHANNEL,
  FEE_KIND_LABELS,
} from "./settlement-fees";

describe("feeReachesPl", () => {
  it("drops a delivery per-order commission — the accrual already has it", () => {
    expect(feeReachesPl("delivery", "order_commission")).toBe(false);
  });

  it("lets every other delivery charge reduce profit", () => {
    // This is the fix. 236,392 fils of Talabat and Beanz charges reduced
    // nothing because the old rule excluded the whole channel.
    expect(feeReachesPl("delivery", "subscription")).toBe(true);
    expect(feeReachesPl("delivery", "processing")).toBe(true);
    expect(feeReachesPl("delivery", "marketing")).toBe(true);
    expect(feeReachesPl("delivery", "promo_funded")).toBe(true);
    expect(feeReachesPl("delivery", "other")).toBe(true);
  });

  it("lets a card commission through — card has no accrual to double", () => {
    expect(feeReachesPl("card", "order_commission")).toBe(true);
    expect(feeReachesPl("benefitpay", "order_commission")).toBe(true);
  });

  it("lets card and BenefitPay processing fees through, as before", () => {
    expect(feeReachesPl("card", "processing")).toBe(true);
    expect(feeReachesPl("benefitpay", "processing")).toBe(true);
  });

  it("drops an untyped entry rather than guessing", () => {
    // Only payouts carry a null kind, and a payout is money arriving, not a
    // charge. Counting one as an expense would be a straightforward error.
    expect(feeReachesPl("delivery", null)).toBe(false);
    expect(feeReachesPl("card", null)).toBe(false);
  });

  it("excludes exactly one of the channel/kind combinations", () => {
    const all = (["card", "benefitpay", "delivery"] as const).flatMap((c) =>
      FEE_KINDS.map((k) => feeReachesPl(c, k)),
    );
    expect(all.filter((x) => !x)).toHaveLength(1);
  });
});

describe("FEE_KINDS_FOR_CHANNEL", () => {
  it("offers a payment rail only the charges it can make", () => {
    expect(FEE_KINDS_FOR_CHANNEL.card).toEqual(["processing", "other"]);
    expect(FEE_KINDS_FOR_CHANNEL.benefitpay).toEqual(["processing", "other"]);
  });

  it("offers a delivery platform every kind", () => {
    expect(FEE_KINDS_FOR_CHANNEL.delivery).toEqual(FEE_KINDS);
  });

  it("labels every kind it offers", () => {
    for (const kinds of Object.values(FEE_KINDS_FOR_CHANNEL)) {
      for (const k of kinds) expect(FEE_KIND_LABELS[k]).toBeTruthy();
    }
  });
});

describe("invoiceStatus", () => {
  it("is pending with nothing recorded", () => {
    expect(invoiceStatus(180_000, 0)).toBe("pending");
  });

  it("is partial part-way", () => {
    expect(invoiceStatus(180_000, 155_000)).toBe("partial");
  });

  it("is settled when the entries cover it", () => {
    expect(invoiceStatus(180_000, 180_000)).toBe("settled");
  });

  it("is settled, not partial, when they overshoot", () => {
    expect(invoiceStatus(180_000, 190_000)).toBe("settled");
  });

  it("treats a zero-total invoice with nothing recorded as pending", () => {
    expect(invoiceStatus(0, 0)).toBe("pending");
  });
});

/**
 * The contract with the database.
 *
 * `fee_is_additional_to_accrual` in 20260810_settlement_allocations.sql is this
 * same rule, written again in SQL because the allocation function cannot call
 * TypeScript. The two have to agree: if SQL retires a receivable that this side
 * says reduces no profit, a charge disappears from the books in one direction
 * and not the other.
 *
 * These rows are the contract. `supabase/tests/settlement_allocations.sql`
 * asserts the identical table against the real function, so the pair is pinned
 * from both sides. The same split was proved load-bearing in B4-3, where
 * `platform_rate_on` and `rateOn` had to answer alike.
 */
describe("feeReachesPl — the contract with the SQL predicate", () => {
  const cases: [LedgerChannel, FeeKind | null, boolean][] = [
    // Already inside the net delivery accrual, so it is neither an expense nor
    // a retirement.
    ["delivery", "order_commission", false],
    // Not inside it: the platform kept these out of what it owed.
    ["delivery", "subscription", true],
    ["delivery", "marketing", true],
    ["delivery", "promo_funded", true],
    ["delivery", "processing", true],
    ["delivery", "other", true],
    // Card and BenefitPay accrue GROSS, so every charge on them is additional
    // — including one labelled as a per-order commission.
    ["card", "order_commission", true],
    ["card", "processing", true],
    ["benefitpay", "processing", true],
    // Untyped: answered false on both sides, and deliberately. It cannot be
    // told from a per-order commission, and treating the unknown as a cost
    // would overstate the expense exactly as treating it as zero understated
    // Keeta's and Beanz's commission.
    ["delivery", null, false],
    ["card", null, false],
    ["benefitpay", null, false],
  ];

  for (const [channel, kind, expected] of cases) {
    it(`${channel} + ${kind ?? "untyped"} → ${expected}`, () => {
      expect(feeReachesPl(channel, kind)).toBe(expected);
    });
  }
});
