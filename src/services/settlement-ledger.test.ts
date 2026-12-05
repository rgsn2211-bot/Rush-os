import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import {
  recordPayout,
  recordCommission,
  removeSettlementPayment,
  getSettlementLedgers,
} from "./money";
import { monthBoundsOf } from "@/lib/dates";

const OWNER = "owner-1";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

function pendingSettlement(over: Record<string, unknown> = {}) {
  return {
    id: `s-${Math.random().toString(36).slice(2)}`,
    channel: "card",
    platform: null,
    period_label: "2026-07-01",
    expected_fils: 10000,
    accrued_fee_fils: null,
    actual_fils: null,
    received_on: null,
    status: "pending",
    note: null,
    sales_date: "2026-07-01",
    gross_fils: 10000,
    source_closing_id: null,
    auto_created: true,
    created_by: OWNER,
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...over,
  };
}

describe("settlement ledger — running total", () => {
  it("pools pending settlements into should-have per channel", async () => {
    const f = makeFakeDb({
      settlements: [
        pendingSettlement({ expected_fils: 10000 }),
        pendingSettlement({ expected_fils: 5000 }),
      ],
    });

    const ledgers = await getSettlementLedgers(db(f));
    const card = ledgers.find((l) => l.channel === "card")!;
    expect(card.shouldHaveFils).toBe(15000);
    expect(card.receivedFils).toBe(0);
    expect(card.commissionFils).toBe(0);
    expect(card.stillOwedFils).toBe(15000);
  });

  it("payout adds cash to the bank and lowers still-owed", async () => {
    const f = makeFakeDb({
      settlements: [pendingSettlement({ expected_fils: 15000 })],
    });

    await recordPayout(
      db(f),
      { channel: "card", amountBhd: 12, receivedOn: "2026-07-20" },
      OWNER,
    );

    // Bank cash-in posted for the payout.
    const mv = f.tables.cash_movements;
    expect(mv).toHaveLength(1);
    expect(mv[0].account).toBe("bank");
    expect(mv[0].direction).toBe("in");
    expect(mv[0].amount_fils).toBe(12000);
    expect(mv[0].source_type).toBe("settlement_payout");

    const card = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "card",
    )!;
    expect(card.receivedFils).toBe(12000);
    expect(card.stillOwedFils).toBe(3000);
  });

  it("commission lowers still-owed without moving cash", async () => {
    const f = makeFakeDb({
      settlements: [pendingSettlement({ expected_fils: 15000 })],
    });

    await recordPayout(
      db(f),
      { channel: "card", amountBhd: 12, receivedOn: "2026-07-20" },
      OWNER,
    );
    await recordCommission(
      db(f),
      {
        channel: "card",
        amountBhd: 3,
        periodFrom: "2026-07-01",
        periodTo: "2026-07-10",
        feeType: "Processing fee",
        feeKind: "processing",
      },
      OWNER,
    );

    // Still only the payout's cash movement — commission does not touch cash.
    expect(f.tables.cash_movements).toHaveLength(1);

    const card = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "card",
    )!;
    expect(card.receivedFils).toBe(12000);
    expect(card.commissionFils).toBe(3000);
    expect(card.stillOwedFils).toBe(0);
  });

  it("deleting a payout reverses the bank credit", async () => {
    const f = makeFakeDb({
      settlements: [pendingSettlement({ expected_fils: 15000 })],
    });
    const payment = await recordPayout(
      db(f),
      { channel: "card", amountBhd: 12, receivedOn: "2026-07-20" },
      OWNER,
    );
    expect(f.tables.cash_movements).toHaveLength(1);

    await removeSettlementPayment(db(f), payment.id);

    expect(f.tables.settlement_payments).toHaveLength(0);
    expect(f.tables.cash_movements).toHaveLength(0);
    const card = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "card",
    )!;
    expect(card.receivedFils).toBe(0);
    expect(card.stillOwedFils).toBe(15000);
  });

  it("tracks a benefitpay ledger like card", async () => {
    const f = makeFakeDb({
      settlements: [
        pendingSettlement({ channel: "benefitpay", expected_fils: 9000 }),
      ],
    });

    await recordPayout(
      db(f),
      { channel: "benefitpay", amountBhd: 9, receivedOn: "2026-07-22" },
      OWNER,
    );

    const bp = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "benefitpay",
    )!;
    expect(bp.shouldHaveFils).toBe(9000);
    expect(bp.receivedFils).toBe(9000);
    expect(bp.stillOwedFils).toBe(0);
    expect(f.tables.cash_movements).toHaveLength(1);
  });

  it("tracks delivery ledgers per platform", async () => {
    const f = makeFakeDb({
      settlements: [
        pendingSettlement({
          channel: "delivery",
          platform: "Talabat",
          expected_fils: 8000,
        }),
        pendingSettlement({
          channel: "delivery",
          platform: "Jahez",
          expected_fils: 6000,
        }),
      ],
    });

    await recordPayout(
      db(f),
      {
        channel: "delivery",
        platform: "Talabat",
        amountBhd: 7,
        receivedOn: "2026-07-25",
      },
      OWNER,
    );

    const ledgers = await getSettlementLedgers(db(f));
    const talabat = ledgers.find((l) => l.platform === "Talabat")!;
    const jahez = ledgers.find((l) => l.platform === "Jahez")!;
    expect(talabat.shouldHaveFils).toBe(8000);
    expect(talabat.receivedFils).toBe(7000);
    expect(talabat.stillOwedFils).toBe(1000);
    // Jahez untouched.
    expect(jahez.receivedFils).toBe(0);
    expect(jahez.stillOwedFils).toBe(6000);
  });
});

/**
 * A receivable is a position, not a month's activity. These assert the two
 * kinds of figure stay apart: narrowing the period must not make a debt look
 * paid, and the period's own flows must be the period's.
 */
describe("settlement ledger — dated", () => {
  const OCT = monthBoundsOf("2026-10-01");
  const NOV = monthBoundsOf("2026-11-01");

  function f3() {
    return makeFakeDb({
      settlements: [
        pendingSettlement({
          channel: "delivery",
          platform: "Talabat",
          sales_date: "2026-09-20",
          expected_fils: 30000,
        }),
        pendingSettlement({
          channel: "delivery",
          platform: "Talabat",
          sales_date: "2026-10-10",
          expected_fils: 20000,
        }),
        pendingSettlement({
          channel: "delivery",
          platform: "Talabat",
          sales_date: "2026-11-10",
          expected_fils: 50000,
        }),
      ],
    });
  }

  it("carries an earlier month's debt into a later period's balance", async () => {
    const l = (await getSettlementLedgers(db(f3()), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
    // September's 30 000 is still owed in October — it did not get paid by the
    // report being run for a different month.
    expect(l.shouldHaveFils).toBe(50000);
    expect(l.stillOwedFils).toBe(50000);
    expect(l.asOf).toBe("2026-10-31");
  });

  it("excludes a later month's sales from an earlier balance", async () => {
    const l = (await getSettlementLedgers(db(f3()), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
    // November's 50 000 had not happened yet.
    expect(l.shouldHaveFils).toBe(50000);
    const nov = (await getSettlementLedgers(db(f3()), NOV)).find(
      (x) => x.platform === "Talabat",
    )!;
    expect(nov.shouldHaveFils).toBe(100000);
  });

  it("reports the period's own accrual separately from the balance", async () => {
    const l = (await getSettlementLedgers(db(f3()), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
    expect(l.periodAccruedFils).toBe(20000);
    // The two are different numbers and must not be conflated: the balance is
    // what is owed, the flow is what this month added to it.
    expect(l.shouldHaveFils).not.toBe(l.periodAccruedFils);
  });

  it("counts a payout in the month the money arrived", async () => {
    const f = f3();
    await recordPayout(
      db(f),
      {
        channel: "delivery",
        platform: "Talabat",
        amountBhd: 25,
        receivedOn: "2026-11-09",
      },
      OWNER,
    );

    const oct = (await getSettlementLedgers(db(f), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
    const nov = (await getSettlementLedgers(db(f), NOV)).find(
      (x) => x.platform === "Talabat",
    )!;

    expect(oct.periodReceivedFils).toBe(0);
    expect(nov.periodReceivedFils).toBe(25000);
    // The balance as at October does not know about a November receipt either.
    expect(oct.receivedFils).toBe(0);
    expect(nov.receivedFils).toBe(25000);
  });

  it("splits a commission that straddles the period edge", async () => {
    const f = f3();
    await recordCommission(
      db(f),
      {
        channel: "delivery",
        platform: "Talabat",
        amountBhd: 12,
        periodFrom: "2026-10-25",
        periodTo: "2026-11-05",
        feeType: "Commission",
        feeKind: "order_commission",
      },
      OWNER,
    );

    const oct = (await getSettlementLedgers(db(f), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
    const nov = (await getSettlementLedgers(db(f), NOV)).find(
      (x) => x.platform === "Talabat",
    )!;

    // 7 of the 12 days are October's.
    expect(oct.periodCommissionFils).toBe(7000);
    expect(nov.periodCommissionFils).toBe(5000);
    expect(oct.periodCommissionFils + nov.periodCommissionFils).toBe(12000);
  });

  it("counts a straddling commission once in the balance, from its start", async () => {
    const f = f3();
    await recordCommission(
      db(f),
      {
        channel: "delivery",
        platform: "Talabat",
        amountBhd: 12,
        periodFrom: "2026-10-25",
        periodTo: "2026-11-05",
        feeType: "Commission",
        feeKind: "order_commission",
      },
      OWNER,
    );

    const oct = (await getSettlementLedgers(db(f), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
    // The balance takes the whole fee from the day the invoice period opens: a
    // part-apportioned balance would not reconcile against the platform's own
    // statement, and splitting it across two balances would count it twice.
    expect(oct.commissionFils).toBe(12000);
    expect(oct.stillOwedFils).toBe(50000 - 12000);
  });

  it("with no period, gives lifetime figures as at today", async () => {
    const f = f3();
    await recordPayout(
      db(f),
      {
        channel: "delivery",
        platform: "Talabat",
        amountBhd: 25,
        receivedOn: "2026-11-09",
      },
      OWNER,
    );
    const l = (await getSettlementLedgers(db(f))).find(
      (x) => x.platform === "Talabat",
    )!;
    expect(l.shouldHaveFils).toBe(100000);
    expect(l.receivedFils).toBe(25000);
    expect(l.periodAccruedFils).toBe(100000);
    expect(l.periodReceivedFils).toBe(25000);
  });

  it("shows an over-received channel as negative, not as zero", async () => {
    const f = makeFakeDb({
      settlements: [
        pendingSettlement({ channel: "card", expected_fils: 10000 }),
      ],
    });
    await recordPayout(
      db(f),
      { channel: "card", amountBhd: 15, receivedOn: "2026-07-20" },
      OWNER,
    );
    const card = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "card",
    )!;
    // 5 000 more arrived than was ever accrued. That is a discrepancy to look
    // at — a duplicated payout, or accruals that are too low — and clamping it
    // to zero is how it would stay hidden.
    expect(card.stillOwedFils).toBe(-5000);
  });
});
