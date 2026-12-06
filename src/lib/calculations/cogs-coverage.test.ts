import { describe, it, expect } from "vitest";
import { cogsCoverageOf, remedyFor } from "./cogs-coverage";

const day = (date: string, netSalesFils = 42930, totalOrders = 17) => ({
  reportDate: date,
  netSalesFils,
  totalOrders,
});
const pos = (occurredOn: string, cogsFils = 10000) => ({
  occurredOn,
  sourceType: "pos_import",
  cogsFils,
});

describe("cogsCoverageOf", () => {
  it("reports nothing when every approved day has POS cost", () => {
    const c = cogsCoverageOf({
      closings: [day("2026-12-01"), day("2026-12-02")],
      imports: [
        { reportDate: "2026-12-01", inventoryDeducted: true },
        { reportDate: "2026-12-02", inventoryDeducted: true },
      ],
      usage: [pos("2026-12-01"), pos("2026-12-02")],
    });
    expect(c.days).toEqual([]);
    expect(c.revenueAtRiskFils).toBe(0);
    expect(c.approvedDays).toBe(2);
    expect(c.daysWithCogs).toBe(2);
  });

  it("finds the live 2026-12-04 case: processed import, stock never deducted", () => {
    // The audited shape exactly: revenue approved, one import at
    // status='processed' with inventory_deducted=false, zero usage rows.
    const c = cogsCoverageOf({
      closings: [day("2026-12-04", 42930, 17)],
      imports: [{ reportDate: "2026-12-04", inventoryDeducted: false }],
      usage: [],
    });
    expect(c.days).toEqual([
      {
        date: "2026-12-04",
        netSalesFils: 42930,
        orders: 17,
        problem: "import_not_deducted",
      },
    ]);
    expect(c.revenueAtRiskFils).toBe(42930);
    expect(c.daysWithCogs).toBe(0);
  });

  it("distinguishes a day with no file from a day whose file never applied", () => {
    const c = cogsCoverageOf({
      closings: [day("2026-12-01"), day("2026-12-02")],
      imports: [{ reportDate: "2026-12-02", inventoryDeducted: false }],
      usage: [],
    });
    expect(c.days.map((d) => d.problem)).toEqual([
      "no_import",
      "import_not_deducted",
    ]);
  });

  it("flags a deduction that ran but matched nothing", () => {
    // Every sales row unmapped or ignored: the flag says applied, no cost came.
    const c = cogsCoverageOf({
      closings: [day("2026-12-01")],
      imports: [{ reportDate: "2026-12-01", inventoryDeducted: true }],
      usage: [],
    });
    expect(c.days[0].problem).toBe("no_cogs");
  });

  it("counts a day as covered when any of its uploads deducted", () => {
    // Re-uploads mean two rows for one day; one applied is enough.
    const c = cogsCoverageOf({
      closings: [day("2026-12-01")],
      imports: [
        { reportDate: "2026-12-01", inventoryDeducted: false },
        { reportDate: "2026-12-01", inventoryDeducted: true },
      ],
      usage: [pos("2026-12-01")],
    });
    expect(c.days).toEqual([]);
  });

  it("does not accept waste or count variance as a day's cost of sales", () => {
    // A day with waste on it still sold things, and that cost is missing.
    const c = cogsCoverageOf({
      closings: [day("2026-12-01")],
      imports: [],
      usage: [
        { occurredOn: "2026-12-01", sourceType: "waste", cogsFils: 5000 },
        { occurredOn: "2026-12-01", sourceType: "count", cogsFils: 2000 },
      ],
    });
    expect(c.days[0].problem).toBe("no_import");
  });

  it("sums the revenue costed at zero across several days", () => {
    const c = cogsCoverageOf({
      closings: [
        day("2026-12-01", 30000),
        day("2026-12-02", 42930),
        day("2026-12-03", 51000),
      ],
      imports: [{ reportDate: "2026-12-03", inventoryDeducted: true }],
      usage: [pos("2026-12-03")],
    });
    expect(c.revenueAtRiskFils).toBe(72930);
    expect(c.daysWithCogs).toBe(1);
    expect(c.approvedDays).toBe(3);
  });

  it("lists problem days oldest first", () => {
    const c = cogsCoverageOf({
      closings: [day("2026-12-09"), day("2026-12-02"), day("2026-12-05")],
      imports: [],
      usage: [],
    });
    expect(c.days.map((d) => d.date)).toEqual([
      "2026-12-02",
      "2026-12-05",
      "2026-12-09",
    ]);
  });

  it("reports cost landing on a day with no approved closing", () => {
    // The mirror image — understated profit. Usually a closing still in review.
    const c = cogsCoverageOf({
      closings: [day("2026-12-01")],
      imports: [{ reportDate: "2026-12-01", inventoryDeducted: true }],
      usage: [pos("2026-12-01"), pos("2026-12-05", 7000)],
    });
    expect(c.days).toEqual([]);
    expect(c.costWithoutRevenue).toEqual([
      { date: "2026-12-05", cogsFils: 7000 },
    ]);
  });

  it("stays silent on a period with no closings at all", () => {
    const c = cogsCoverageOf({ closings: [], imports: [], usage: [] });
    expect(c.days).toEqual([]);
    expect(c.approvedDays).toBe(0);
    expect(c.revenueAtRiskFils).toBe(0);
  });

  it("gives every problem a remedy naming what to do", () => {
    for (const p of ["no_import", "import_not_deducted", "no_cogs"] as const) {
      expect(remedyFor(p).length).toBeGreaterThan(20);
    }
  });
});
