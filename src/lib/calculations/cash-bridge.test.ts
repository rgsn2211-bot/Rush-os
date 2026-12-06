import { describe, it, expect } from "vitest";
import { cashBridgeOf, type BridgeInput } from "./cash-bridge";

const base: BridgeInput = {
  profit: {
    netProfitFils: 0,
    revenueFils: 0,
    cogsFils: 0,
    lossesFils: 0,
    expensesFils: 0,
    feesFils: 0,
    otherPlFils: 0,
  },
  cash: [],
  openingCashFils: 0,
  closingCashFils: 0,
};

const lineFor = (b: ReturnType<typeof cashBridgeOf>, key: string) =>
  b.lines.find((l) => l.key === key)!.fils;

describe("cashBridgeOf", () => {
  it("reconciles the live November shape to the fil", () => {
    // Every figure below was read from the production database for
    // 2026-11-01 → 2026-12-01: revenue 1,002,050 of which 39,500 was cash in
    // the till; COGS 328,504; waste and shrinkage 128,492; expenses recognised
    // 600,000 but 865,000 actually paid; stock received 484,630 but 289,955
    // paid for; 746,756 of settlement payouts banked.
    const fees = 180000;
    const netProfit =
      1002050 - 328504 - 600000 - fees - 128492 + 0; // = −234,946
    const bridge = cashBridgeOf({
      ...base,
      profit: {
        netProfitFils: netProfit,
        revenueFils: 1002050,
        cogsFils: 328504,
        lossesFils: 128492,
        expensesFils: 600000,
        feesFils: fees,
        otherPlFils: 0,
      },
      cash: [
        { sourceType: "settlement_payout", netFils: 746756 },
        { sourceType: "daily_closing", netFils: 39500 },
        { sourceType: "expense", netFils: -865000 },
        { sourceType: "purchase_payment", netFils: -289955 },
      ],
      openingCashFils: 100000,
      closingCashFils: 100000 - 368699,
    });

    expect(bridge.actualChangeFils).toBe(-368699);
    expect(bridge.residualFils).toBe(0);
    expect(bridge.explainedChangeFils).toBe(-368699);

    // And the lines say why, in the owner's terms.
    expect(lineFor(bridge, "sales")).toBe(746756 + 39500 - (1002050 - fees));
    expect(lineFor(bridge, "stock")).toBe(-289955 + 328504 + 128492);
    expect(lineFor(bridge, "expenses")).toBe(-865000 + 600000);
  });

  it("closes exactly when nothing happened", () => {
    const bridge = cashBridgeOf(base);
    expect(bridge.residualFils).toBe(0);
    expect(bridge.actualChangeFils).toBe(0);
  });

  it("explains a profitable month that still lost cash", () => {
    // 100.000 of profit, all of it on card, none of it banked yet, and last
    // month's bills paid this month. Profit up, bank down — the shape the
    // audit found and could not explain.
    const bridge = cashBridgeOf({
      ...base,
      profit: {
        netProfitFils: 100000,
        revenueFils: 300000,
        cogsFils: 100000,
        lossesFils: 0,
        expensesFils: 100000,
        feesFils: 0,
        otherPlFils: 0,
      },
      cash: [{ sourceType: "expense", netFils: -250000 }],
      openingCashFils: 400000,
      closingCashFils: 150000,
    });

    expect(bridge.netProfitFils).toBe(100000);
    expect(bridge.actualChangeFils).toBe(-250000);
    expect(bridge.residualFils).toBe(0);
    expect(lineFor(bridge, "sales")).toBe(-300000); // none of it arrived
    expect(lineFor(bridge, "expenses")).toBe(-150000); // paid more than charged
  });

  it("treats owner money as financing, not profit", () => {
    const bridge = cashBridgeOf({
      ...base,
      cash: [{ sourceType: "owner_capital", netFils: 517060 }],
      closingCashFils: 517060,
    });
    expect(bridge.netProfitFils).toBe(0);
    expect(lineFor(bridge, "capital")).toBe(517060);
    expect(bridge.residualFils).toBe(0);
  });

  it("nets both legs of a register-to-bank transfer to nothing", () => {
    // Total cash is unchanged by a deposit, so the bridge must not show one.
    const bridge = cashBridgeOf({
      ...base,
      cash: [
        { sourceType: "cash_transfer", netFils: -491024 },
        { sourceType: "cash_transfer", netFils: 491024 },
      ],
    });
    expect(lineFor(bridge, "other")).toBe(0);
    expect(bridge.residualFils).toBe(0);
  });

  it("carries an untagged movement into Other without calling it unmapped", () => {
    // The 2026-06-30 deposit pair predates source tagging. Untagged is a known
    // state, not a gap in this mapping.
    const bridge = cashBridgeOf({
      ...base,
      cash: [{ sourceType: null, netFils: -491024 }],
      closingCashFils: -491024,
    });
    expect(lineFor(bridge, "other")).toBe(-491024);
    expect(bridge.unmappedSources).toEqual([]);
    expect(bridge.residualFils).toBe(0);
  });

  it("names a source type nobody mapped, instead of absorbing it", () => {
    // The bridge still closes — `other` is a catch-all — but a new source type
    // means money is moving for a reason this statement does not describe, and
    // silence would be the wrong answer.
    const bridge = cashBridgeOf({
      ...base,
      cash: [{ sourceType: "grant_received", netFils: 250000 }],
      closingCashFils: 250000,
    });
    expect(bridge.unmappedSources).toEqual(["grant_received"]);
    expect(lineFor(bridge, "other")).toBe(250000);
    expect(bridge.residualFils).toBe(0);
  });

  it("reports a residual when the closing balance disagrees with the ledger", () => {
    // Opening and closing come from one source and the movements from another;
    // if they ever disagree the bridge says so rather than quietly balancing.
    const bridge = cashBridgeOf({
      ...base,
      cash: [{ sourceType: "daily_closing", netFils: 50000 }],
      profit: { ...base.profit, netProfitFils: 50000, revenueFils: 50000 },
      openingCashFils: 0,
      closingCashFils: 47000,
    });
    expect(bridge.explainedChangeFils).toBe(50000);
    expect(bridge.actualChangeFils).toBe(47000);
    expect(bridge.residualFils).toBe(-3000);
  });

  it("keeps a P&L-affecting adjustment from counting twice", () => {
    // A balance check flagged affects_pl is already inside net profit via
    // otherPl. Its cash movement must not add to the change again.
    const bridge = cashBridgeOf({
      ...base,
      profit: { ...base.profit, netProfitFils: -171771, otherPlFils: -171771 },
      cash: [{ sourceType: "balance_adjustment", netFils: -171771 }],
      closingCashFils: -171771,
    });
    expect(lineFor(bridge, "other")).toBe(0);
    expect(bridge.explainedChangeFils).toBe(-171771);
    expect(bridge.residualFils).toBe(0);
  });

  it("holds the identity for arbitrary figures", () => {
    // The guard on the whole construction: for any inputs, netProfit plus the
    // lines equals the ledger's change. If a line is ever added, removed or
    // mis-signed, this fails.
    const bridge = cashBridgeOf({
      profit: {
        netProfitFils: 123456 - 45678 - 23456 - 3456 - 7890 + 1234,
        revenueFils: 123456,
        cogsFils: 45678,
        lossesFils: 7890,
        expensesFils: 23456,
        feesFils: 3456,
        otherPlFils: 1234,
      },
      cash: [
        { sourceType: "daily_closing", netFils: 11111 },
        { sourceType: "settlement_payout", netFils: 22222 },
        { sourceType: "purchase_payment", netFils: -33333 },
        { sourceType: "expense", netFils: -4444 },
        { sourceType: "owner_capital", netFils: 5555 },
        { sourceType: "balance_adjustment", netFils: -666 },
        { sourceType: null, netFils: 77 },
      ],
      openingCashFils: 999,
      closingCashFils: 999 + 11111 + 22222 - 33333 - 4444 + 5555 - 666 + 77,
    });
    expect(bridge.residualFils).toBe(0);
  });
});
