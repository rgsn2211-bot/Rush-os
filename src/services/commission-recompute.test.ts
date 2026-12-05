import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { resolvePeriod } from "@/lib/dates";
import {
  previewCommissionRecompute,
  applyCommissionRecompute,
  addPlatformRate,
  removePlatformRate,
} from "./delivery";

const OWNER = "owner-1";
const PLATFORM = "11111111-1111-4111-8111-111111111111";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * Beanz in miniature: configured at 12.5%, accrued at 10.00%.
 *
 * Two days, both accrued at 10%. The rate history says 10% until November and
 * 12.5% from the 1st, so only the November day is wrong.
 */
function seed(over: { rates?: Record<string, unknown>[] } = {}) {
  return makeFakeDb({
    delivery_platforms: [
      {
        id: PLATFORM,
        name: "Beanz",
        commission_bps: 1250,
        fixed_fee_fils: 0,
        active: true,
        sort_order: 0,
      },
    ],
    delivery_platform_rates:
      over.rates ??
      [
        {
          id: "rate-old",
          platform_id: PLATFORM,
          effective_from: "2026-07-01",
          commission_bps: 1000,
          fixed_fee_fils: 0,
          note: null,
        },
        {
          id: "rate-new",
          platform_id: PLATFORM,
          effective_from: "2026-11-01",
          commission_bps: 1250,
          fixed_fee_fils: 0,
          note: null,
        },
      ],
    daily_closing_delivery_lines: [
      {
        id: "l1",
        closing_id: "c-oct",
        platform_id: PLATFORM,
        sales_fils: 100000,
        orders: 10,
      },
      {
        id: "l2",
        closing_id: "c-nov",
        platform_id: PLATFORM,
        sales_fils: 200000,
        orders: 20,
      },
    ],
    settlements: [
      {
        id: "s-oct",
        channel: "delivery",
        platform: "Beanz",
        period_label: "2026-10-10",
        sales_date: "2026-10-10",
        expected_fils: 90000,
        accrued_fee_fils: 10000,
        received_fee_fils: null,
        actual_fils: null,
        received_on: null,
        gross_fils: 100000,
        source_closing_id: "c-oct",
        auto_created: true,
        status: "pending",
        note: null,
        created_by: OWNER,
      },
      {
        id: "s-nov",
        channel: "delivery",
        platform: "Beanz",
        period_label: "2026-11-10",
        sales_date: "2026-11-10",
        expected_fils: 180000,
        accrued_fee_fils: 20000,
        received_fee_fils: null,
        actual_fils: null,
        received_on: null,
        gross_fils: 200000,
        source_closing_id: "c-nov",
        auto_created: true,
        status: "pending",
        note: null,
        created_by: OWNER,
      },
    ],
  });
}

const BOTH = resolvePeriod("2026-10-01", "2026-11-30");

describe("previewCommissionRecompute", () => {
  it("lists only the days whose accrual disagrees with the rate", async () => {
    const p = await previewCommissionRecompute(db(seed()), PLATFORM, BOTH);
    expect(p.days.map((d) => d.salesDate)).toEqual(["2026-11-10"]);
  });

  it("works the figure out from the rate in force on the sales date", async () => {
    const p = await previewCommissionRecompute(db(seed()), PLATFORM, BOTH);
    const nov = p.days[0];
    expect(nov.commissionBps).toBe(1250);
    expect(nov.beforeFils).toBe(20000);
    expect(nov.afterFils).toBe(25000);
    expect(nov.deltaFils).toBe(5000);
  });

  it("says what it does to profit, with the right sign", async () => {
    const p = await previewCommissionRecompute(db(seed()), PLATFORM, BOTH);
    // More commission is more expense, so less profit.
    expect(p.deltaFils).toBe(5000);
    expect(p.netProfitDeltaFils).toBe(-5000);
  });

  it("changes nothing — a preview is a read", async () => {
    const f = seed();
    await previewCommissionRecompute(db(f), PLATFORM, BOTH);
    expect(f.tables.settlements[1].accrued_fee_fils).toBe(20000);
    expect(f.tables.settlements[1].expected_fils).toBe(180000);
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("names the days with no rate on record instead of charging zero", async () => {
    // Drop the opening rate: October now precedes every recorded rate.
    const f = seed({
      rates: [
        {
          id: "rate-new",
          platform_id: PLATFORM,
          effective_from: "2026-11-01",
          commission_bps: 1250,
          fixed_fee_fils: 0,
          note: null,
        },
      ],
    });
    const p = await previewCommissionRecompute(db(f), PLATFORM, BOTH);
    expect(p.missingRateDates).toEqual(["2026-10-10"]);
    // And October is not in the list of days to change — it is not "0% now".
    expect(p.days.map((d) => d.salesDate)).toEqual(["2026-11-10"]);
  });

  it("names a reconciled day rather than silently skipping it", async () => {
    const f = seed();
    f.tables.settlements[1].status = "received";
    f.tables.settlements[1].actual_fils = 180000;
    const p = await previewCommissionRecompute(db(f), PLATFORM, BOTH);
    expect(p.reconciledDates).toEqual(["2026-11-10"]);
    expect(p.days).toHaveLength(0);
  });

  it("counts the per-order fee per order", async () => {
    const f = seed({
      rates: [
        {
          id: "rate-old",
          platform_id: PLATFORM,
          effective_from: "2026-07-01",
          commission_bps: 1000,
          fixed_fee_fils: 150,
          note: null,
        },
      ],
    });
    const p = await previewCommissionRecompute(db(f), PLATFORM, BOTH);
    const oct = p.days.find((d) => d.salesDate === "2026-10-10")!;
    // 10% of 100 000 = 10 000, plus 10 orders x 150.
    expect(oct.afterFils).toBe(11500);
  });

  it("ignores days outside the period", async () => {
    const p = await previewCommissionRecompute(
      db(seed()),
      PLATFORM,
      resolvePeriod("2026-10-01", "2026-10-31"),
    );
    expect(p.days).toHaveLength(0);
  });

  it("ignores another platform's days", async () => {
    const f = seed();
    f.tables.settlements[1].platform = "Talabat";
    const p = await previewCommissionRecompute(db(f), PLATFORM, BOTH);
    expect(p.days).toHaveLength(0);
  });
});

describe("applyCommissionRecompute", () => {
  it("asks the database for one transaction, not a sequence of writes", async () => {
    const f = seed();
    await applyCommissionRecompute(
      db(f),
      {
        platformId: PLATFORM,
        periodFrom: "2026-10-01",
        periodTo: "2026-11-30",
        note: "rate change was missed",
      },
      OWNER,
    );

    expect(f.rpcCalls).toHaveLength(1);
    expect(f.rpcCalls[0].fn).toBe("recompute_platform_commission");
    expect(f.rpcCalls[0].args).toMatchObject({
      p_platform_id: PLATFORM,
      p_period_from: "2026-10-01",
      p_period_to: "2026-11-30",
      p_note: "rate change was missed",
      p_actor: OWNER,
    });
    // Nothing moved outside the transaction.
    expect(f.tables.settlements[1].accrued_fee_fils).toBe(20000);
  });

  it("surfaces a refusal instead of reporting success", async () => {
    const f = seed();
    f.failRpc(
      "recompute_platform_commission",
      "No rate is on record for Beanz on 2026-10-10.",
    );
    await expect(
      applyCommissionRecompute(
        db(f),
        {
          platformId: PLATFORM,
          periodFrom: "2026-10-01",
          periodTo: "2026-11-30",
        },
        OWNER,
      ),
    ).rejects.toThrow(/No rate is on record/);
  });
});

describe("rate history", () => {
  it("refuses a second rate starting on the same day", async () => {
    // Two rates from one date would make "the rate in force" ambiguous.
    await expect(
      addPlatformRate(
        db(seed()),
        {
          platformId: PLATFORM,
          effectiveFrom: "2026-11-01",
          commissionPct: 15,
          fixedFeeBhd: 0,
        },
        OWNER,
      ),
    ).rejects.toThrow(/already starts on 2026-11-01/);
  });

  it("records a rate without re-accruing anything", async () => {
    const f = seed();
    await addPlatformRate(
      db(f),
      {
        platformId: PLATFORM,
        effectiveFrom: "2026-12-01",
        commissionPct: 15,
        fixedFeeBhd: 0.15,
      },
      OWNER,
    );
    const added = f.tables.delivery_platform_rates.find(
      (r) => r.effective_from === "2026-12-01",
    )!;
    expect(added.commission_bps).toBe(1500);
    expect(added.fixed_fee_fils).toBe(150);
    // Past days keep what they were accrued at until a recompute is run and
    // previewed. Adding a rate must not move a closed month's profit.
    expect(f.tables.settlements[0].accrued_fee_fils).toBe(10000);
    expect(f.tables.settlements[1].accrued_fee_fils).toBe(20000);
  });

  it("refuses to delete the only rate on record", async () => {
    const f = seed({
      rates: [
        {
          id: "rate-only",
          platform_id: PLATFORM,
          effective_from: "2026-07-01",
          commission_bps: 1000,
          fixed_fee_fils: 0,
          note: null,
        },
      ],
    });
    await expect(
      removePlatformRate(db(f), PLATFORM, "rate-only"),
    ).rejects.toThrow(/only rate on record/);
  });

  it("refuses to delete a rate belonging to another platform", async () => {
    await expect(
      removePlatformRate(db(seed()), PLATFORM, "rate-elsewhere"),
    ).rejects.toThrow(/not found for this platform/);
  });
});
