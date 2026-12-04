import { describe, it, expect } from "vitest";
import { computeExpectedDrawer, cashVarianceFils } from "./drawer";

const row = (
  direction: "in" | "out",
  amountFils: number,
  sourceType: string | null = null,
  sourceId: string | null = null,
) => ({ direction, amountFils, sourceType, sourceId });

describe("computeExpectedDrawer — everything that moved the till counts", () => {
  it("adds opening cash and the day's sales, and takes off what left", () => {
    const d = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 20000,
      dayRows: [row("out", 5000, "register_cash_out", "c-1")],
      outflowSources: [
        { id: "c-1", sourceType: "register_cash_out", amountFils: 5000 },
      ],
    });

    expect(d.expectedFils).toBe(65000);
    // Counted once: the cash-out is in the ledger, so it is not also pending.
    expect(d.unpostedOutFils).toBe(0);
  });

  /**
   * The five outflow kinds the old calculation could not see. It read only
   * `register_cash_outs` and cash purchases, so each of these left the till
   * without changing the expected figure — and the shortage showed up as the
   * worker's.
   */
  it.each([
    ["a cash expense", "expense"],
    ["a deposit to the bank", "cash_transfer"],
    ["a manual cash-log entry", null],
    ["a balance adjustment", "balance_adjustment"],
    ["an approved cash purchase", "purchase"],
  ])("sees %s leaving the drawer", (_label, sourceType) => {
    const d = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 0,
      dayRows: [row("out", 9500, sourceType, sourceType ? "s-1" : null)],
      outflowSources: [],
    });

    expect(d.ledgerOutFils).toBe(9500);
    expect(d.expectedFils).toBe(40500);
  });

  it("counts money in that was not a sale", () => {
    // An owner injection: 517.060 BHD of these exist in the ledger.
    const d = computeExpectedDrawer({
      openingFils: 0,
      cashSalesFils: 0,
      dayRows: [row("in", 100000)],
      outflowSources: [],
    });

    expect(d.otherInFils).toBe(100000);
    expect(d.expectedFils).toBe(100000);
  });

  it("takes off cash that left but is not in the ledger yet", () => {
    // A cash purchase the owner has not approved. The cash is gone from the
    // drawer; the ledger does not know yet.
    const d = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 0,
      dayRows: [],
      outflowSources: [{ id: "p-1", sourceType: "purchase", amountFils: 12000 }],
    });

    expect(d.unpostedOutFils).toBe(12000);
    expect(d.expectedFils).toBe(38000);
  });

  it("does not count an outflow twice once it is posted", () => {
    const d = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 0,
      dayRows: [row("out", 12000, "purchase", "p-1")],
      outflowSources: [{ id: "p-1", sourceType: "purchase", amountFils: 12000 }],
    });

    expect(d.ledgerOutFils).toBe(12000);
    expect(d.unpostedOutFils).toBe(0);
    expect(d.expectedFils).toBe(38000);
  });

  it("matches pending outflows by id, not by amount", () => {
    // Two genuine cash purchases of the same value on one day — one posted, one
    // not. Matching on the amount would see the posted one and drop the other,
    // the same mistake value-matching makes with payouts.
    const d = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 0,
      dayRows: [row("out", 12000, "purchase", "p-1")],
      outflowSources: [
        { id: "p-1", sourceType: "purchase", amountFils: 12000 },
        { id: "p-2", sourceType: "purchase", amountFils: 12000 },
      ],
    });

    expect(d.unpostedOutFils).toBe(12000);
    expect(d.expectedFils).toBe(26000);
  });

  it("re-reads the same answer after the closing has posted its sales", () => {
    // The approval path recomputes the expected figure. By then the closing's
    // own cash sales are in the ledger, so without the exclusion they would be
    // counted twice and every approved day would look 2x over.
    const before = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 20000,
      dayRows: [],
      outflowSources: [],
      ignoreSourceId: "closing-1",
    });
    const after = computeExpectedDrawer({
      openingFils: 50000,
      cashSalesFils: 20000,
      dayRows: [row("in", 20000, "daily_closing", "closing-1")],
      outflowSources: [],
      ignoreSourceId: "closing-1",
    });

    expect(before.expectedFils).toBe(70000);
    expect(after.expectedFils).toBe(70000);
  });

  it("still counts another closing's movements", () => {
    // Only this closing is excluded. A different day's movement dated here is
    // real money in the till.
    const d = computeExpectedDrawer({
      openingFils: 0,
      cashSalesFils: 0,
      dayRows: [row("in", 7000, "daily_closing", "closing-2")],
      outflowSources: [],
      ignoreSourceId: "closing-1",
    });

    expect(d.expectedFils).toBe(7000);
  });

  it("can report a negative expected figure", () => {
    // The register really did go negative for ten weeks. Clamping at zero
    // would hide it.
    const d = computeExpectedDrawer({
      openingFils: 55856,
      cashSalesFils: 0,
      dayRows: [row("out", 99500, "expense", "e-1")],
      outflowSources: [],
    });

    expect(d.expectedFils).toBe(-43644);
  });
});

describe("cashVarianceFils — a missing count is not a zero count", () => {
  it("is null when nothing was counted", () => {
    expect(cashVarianceFils(null, 65000)).toBeNull();
  });

  it("is the real difference for a genuine zero count", () => {
    // A day with no cash trading: the till was counted, and it was empty.
    expect(cashVarianceFils(0, 0)).toBe(0);
    // And where something was expected, an empty till is a real shortage.
    expect(cashVarianceFils(0, 40000)).toBe(-40000);
  });

  it("is signed: over as well as short", () => {
    expect(cashVarianceFils(70000, 65000)).toBe(5000);
    expect(cashVarianceFils(60000, 65000)).toBe(-5000);
  });
});
