import { describe, it, expect } from "vitest";
import { capitalPositionOf, fundingGapFils } from "./owner-capital";
import type { OwnerCapitalEntry } from "@/types/money";

function entry(
  kind: "contribution" | "withdrawal",
  amountFils: number,
  occurredOn = "2026-07-01",
): OwnerCapitalEntry {
  return {
    id: `${kind}-${amountFils}-${occurredOn}`,
    kind,
    account: "register",
    amountFils,
    occurredOn,
    note: null,
    adoptedMovement: false,
    createdBy: "owner-1",
    createdAt: `${occurredOn}T00:00:00Z`,
  };
}

describe("capitalPositionOf", () => {
  it("reads zero from nothing, rather than guessing", async () => {
    // The shop's 517.060 BHD is real but unclassified. This figure must say
    // "nothing classified yet" and let the page ask, not infer an amount from
    // what a movement's reason happens to be worded as.
    expect(capitalPositionOf([])).toEqual({
      contributedFils: 0,
      withdrawnFils: 0,
      netFils: 0,
      entryCount: 0,
    });
  });

  it("totals contributions and withdrawals separately and nets them", () => {
    const p = capitalPositionOf([
      entry("contribution", 500000),
      entry("contribution", 17060),
      entry("withdrawal", 20000),
    ]);
    expect(p.contributedFils).toBe(517060);
    expect(p.withdrawnFils).toBe(20000);
    expect(p.netFils).toBe(497060);
    expect(p.entryCount).toBe(3);
  });

  it("keeps both gross figures, not only the net", () => {
    // "I put in 517 and took out 20" and "I put in 497" are different facts
    // about the same net. A withdrawal the owner forgot is only visible in the
    // gross pair.
    const a = capitalPositionOf([
      entry("contribution", 517060),
      entry("withdrawal", 20000),
    ]);
    const b = capitalPositionOf([entry("contribution", 497060)]);
    expect(a.netFils).toBe(b.netFils);
    expect(a.contributedFils).not.toBe(b.contributedFils);
  });

  it("nets below zero when more has come out than went in", () => {
    // A real position for a shop the owner has drawn from. Clamping it at zero
    // would hide money that genuinely left.
    const p = capitalPositionOf([
      entry("contribution", 10000),
      entry("withdrawal", 25000),
    ]);
    expect(p.netFils).toBe(-15000);
  });

  it("adds in whole fils, with no floating-point money", () => {
    const p = capitalPositionOf([
      entry("contribution", 1),
      entry("contribution", 2),
      entry("withdrawal", 3),
    ]);
    expect(p.netFils).toBe(0);
    expect(Number.isInteger(p.netFils)).toBe(true);
  });
});

describe("fundingGapFils", () => {
  it("is what the owner put in that is no longer in an account", () => {
    // The live shape: 497.060 put in, −288.836 on hand. 785.896 BHD has left
    // the accounts — into stock, into unpaid app sales, and into losses.
    expect(
      fundingGapFils({
        netCapitalFils: 497060,
        openingBalanceFils: 0,
        totalMoneyFils: -288836,
      }),
    ).toBe(785896);
  });

  it("is negative when the accounts hold more than was put in", () => {
    // A shop that has funded itself. The sign has to survive, because the page
    // says something different in each case.
    expect(
      fundingGapFils({
        netCapitalFils: 100000,
        openingBalanceFils: 0,
        totalMoneyFils: 150000,
      }),
    ).toBe(-50000);
  });

  it("counts an opening balance as money that was already there", () => {
    // Neither account has one today, so leaving it out would look harmless.
    // The moment B5-1's opening balance is used, omitting it would overstate
    // the gap by the float and the owner would be told their money had gone
    // somewhere when it had not.
    const withFloat = fundingGapFils({
      netCapitalFils: 100000,
      openingBalanceFils: 50000,
      totalMoneyFils: 120000,
    });
    const withoutFloat = fundingGapFils({
      netCapitalFils: 100000,
      openingBalanceFils: 0,
      totalMoneyFils: 120000,
    });
    expect(withFloat).toBe(30000);
    expect(withoutFloat).toBe(-20000);
    expect(withFloat - withoutFloat).toBe(50000);
  });

  it("is zero when nothing has moved at all", () => {
    expect(
      fundingGapFils({
        netCapitalFils: 0,
        openingBalanceFils: 0,
        totalMoneyFils: 0,
      }),
    ).toBe(0);
  });
});
