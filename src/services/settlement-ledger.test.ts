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

/**
 * What RETIRING an accrual does — which days a receipt clears, how a day splits
 * between two receipts, that it comes apart again exactly — is proved against a
 * real Postgres in `supabase/tests/settlement_allocations.sql`. The stub's
 * `rpc` is a recorder, not an implementation, so allocation does not happen
 * here.
 *
 * These cases assert the two things that are the SERVICE's to get right: that
 * recording money asks for the allocation at all, and that the ledger's
 * arithmetic reads each day's own retired figure rather than subtracting three
 * pooled totals from one another. `retired_fils` is therefore seeded in the
 * fixtures, as the database would have left it.
 */
const allocationFor = (f: FakeDb, paymentId: string) =>
  f.rpcCalls.find(
    (c) =>
      c.fn === "allocate_settlement_payment" &&
      c.args.p_payment_id === paymentId,
  );

function pendingSettlement(over: Record<string, unknown> = {}) {
  return {
    id: `s-${Math.random().toString(36).slice(2)}`,
    channel: "card",
    platform: null,
    period_label: "2026-07-01",
    expected_fils: 10000,
    accrued_fee_fils: null,
    retired_fils: 0,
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

    // And it asks the database to retire the days it paid for. Before this,
    // recording a payout touched no settlement at all, which is why 560 of 561
    // read `pending` with the money in the bank.
    const { payment } = await recordPayout(
      db(f),
      { channel: "card", amountBhd: 1, receivedOn: "2026-07-21" },
      OWNER,
    );
    expect(allocationFor(f, payment.id)).toBeTruthy();

    const card = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "card",
    )!;
    expect(card.receivedFils).toBe(13000);
  });

  it("reads still-owed from each day, not from the pooled totals", async () => {
    // Two days: one settled by an earlier receipt, one half settled. The
    // pooled formula (should-have − received − commission) cannot tell these
    // apart from a single untouched day of the same size.
    const f = makeFakeDb({
      settlements: [
        pendingSettlement({
          expected_fils: 10000,
          retired_fils: 10000,
          status: "received",
          sales_date: "2026-07-01",
        }),
        pendingSettlement({
          expected_fils: 10000,
          retired_fils: 4000,
          sales_date: "2026-07-02",
        }),
        pendingSettlement({ expected_fils: 10000, sales_date: "2026-07-03" }),
      ],
    });

    const card = (await getSettlementLedgers(db(f))).find(
      (l) => l.channel === "card",
    )!;
    expect(card.shouldHaveFils).toBe(30000);
    expect(card.stillOwedFils).toBe(16000);
    // And it names the days, which is the figure the owner can act on.
    expect(card.outstandingDays.map((d) => d.salesDate)).toEqual([
      "2026-07-02",
      "2026-07-03",
    ]);
    expect(card.outstandingDays[0].outstandingFils).toBe(6000);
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
  });

  it("asks to retire the days a kept fee was kept from", async () => {
    // Card accrues gross, so the processor's cut is part of what settles a day.
    const f = makeFakeDb({
      settlements: [pendingSettlement({ expected_fils: 15000 })],
      cash_movements: [],
    });
    const { payment } = await recordCommission(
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
    expect(allocationFor(f, payment.id)).toBeTruthy();
    // No cash moved: the money never arrived to be banked.
    expect(f.tables.cash_movements).toHaveLength(0);
  });

  it("deleting a payout reverses the bank credit", async () => {
    const f = makeFakeDb({
      settlements: [pendingSettlement({ expected_fils: 15000 })],
    });
    const { payment: payment } = await recordPayout(
      db(f),
      { channel: "card", amountBhd: 12, receivedOn: "2026-07-20" },
      OWNER,
    );
    expect(f.tables.cash_movements).toHaveLength(1);

    await removeSettlementPayment(db(f), payment.id);

    // One call. Un-retiring the days, reversing the bank credit and removing
    // the entry are three writes that must not split: the old path did them
    // separately with the delete first, so a failure afterwards left money in
    // the bank and days marked received with nothing behind them.
    const del = f.rpcCalls.filter((c) => c.fn === "delete_settlement_payment");
    expect(del).toHaveLength(1);
    expect(del[0].args.p_payment_id).toBe(payment.id);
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
    // Jahez untouched: a payout names its platform, and the ledgers stay apart.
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

    // But it does NOT come off what Talabat still owes. A delivery day accrues
    // NET of its per-order commission, so subtracting the recorded entry too
    // writes the receivable down twice — which the pooled formula did, by
    // 236,392 fils across Talabat and Beanz in production. The same 236,392
    // that B4-2 found was reducing no month's profit: one typing decision
    // settles both, and it cannot be had both ways.
    expect(oct.stillOwedFils).toBe(50000);
  });

  it("a kept fee that IS additional does come off what is owed", async () => {
    // The other half of the rule, so the case above cannot pass by the ledger
    // simply ignoring every charge. A subscription is not inside the accrual,
    // so the day it was kept from is settled by it — which the database records
    // as retired, and the ledger reads from the day.
    const f = f3();
    f.tables.settlements[0].retired_fils = 12000;
    const oct = (await getSettlementLedgers(db(f), OCT)).find(
      (x) => x.platform === "Talabat",
    )!;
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

  it("reports money that matched no accrued day, instead of a negative total", async () => {
    // 5,000 more arrived than was ever accrued. That is a discrepancy to look
    // at — a duplicated payout, or accruals that are too low.
    //
    // It used to surface as a NEGATIVE still-owed, because still-owed was
    // `pooled accrual − received − commission`. Now that it is the sum of what
    // is left on each day it cannot go below zero, so the discrepancy comes
    // back from the allocation itself as the amount it could not place, and
    // `recordPayout` hands it to the caller. The figure is still shown; it is
    // attached to the payout that caused it rather than smeared over a channel.
    const f = makeFakeDb({
      settlements: [
        pendingSettlement({ channel: "card", expected_fils: 10000 }),
      ],
      cash_movements: [],
    });
    f.returnRpc("allocate_settlement_payment", 5000);

    const { unallocatedFils } = await recordPayout(
      db(f),
      { channel: "card", amountBhd: 15, receivedOn: "2026-07-20" },
      OWNER,
    );
    expect(unallocatedFils).toBe(5000);

    // And the money is still banked: it did arrive, whatever it was for.
    expect(f.tables.cash_movements).toHaveLength(1);
    expect(f.tables.cash_movements[0].amount_fils).toBe(15000);
  });
});
