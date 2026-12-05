import { describe, it, expect } from "vitest";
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
