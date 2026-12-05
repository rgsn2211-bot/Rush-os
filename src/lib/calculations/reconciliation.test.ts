import { describe, it, expect } from "vitest";
import {
  reconciliationOf,
  unexplainedFils,
  driftOf,
} from "./reconciliation";
import type { BankReconciliation, CashMovement } from "@/types/money";

function mv(over: Partial<CashMovement> = {}): CashMovement {
  return {
    id: "m-1",
    direction: "out",
    reason: "Payment",
    amountFils: 10000,
    method: "Bank transfer",
    occurredOn: "2026-09-10",
    affectsPl: false,
    account: "bank",
    sourceType: null,
    sourceId: null,
    clearedOn: null,
    note: null,
    createdBy: "owner-1",
    createdAt: "2026-09-10T00:00:00Z",
    updatedAt: "2026-09-10T00:00:00Z",
    ...over,
  };
}

describe("reconciliationOf", () => {
  it("keeps the identity: book − cleared is exactly what is outstanding", () => {
    // The whole feature rests on this. If the three figures did not add up,
    // the owner would be shown a gap with no list behind it — which is the
    // situation that let 174.099 BHD be written off as "other".
    const r = reconciliationOf({
      account: "bank",
      asOf: "2026-09-17",
      movements: [
        mv({ id: "a", direction: "in", amountFils: 500000, clearedOn: "2026-09-17" }),
        mv({ id: "b", amountFils: 120000, clearedOn: "2026-09-17" }),
        mv({ id: "c", amountFils: 45000 }),
        mv({ id: "d", direction: "in", amountFils: 7000 }),
      ],
    });
    expect(r.bookBalanceFils).toBe(500000 - 120000 - 45000 + 7000);
    expect(r.clearedBalanceFils).toBe(500000 - 120000);
    expect(r.outstandingNetFils).toBe(-45000 + 7000);
    expect(r.bookBalanceFils - r.clearedBalanceFils).toBe(r.outstandingNetFils);
  });

  it("lists the outstanding items, so a gap has names in it", () => {
    const r = reconciliationOf({
      account: "bank",
      asOf: "2026-09-17",
      movements: [
        mv({ id: "cleared", clearedOn: "2026-09-17" }),
        mv({ id: "late-1", occurredOn: "2026-09-15" }),
        mv({ id: "late-2", occurredOn: "2026-09-02" }),
      ],
    });
    // Oldest first: the owner reads a statement top to bottom.
    expect(r.outstanding.map((m) => m.id)).toEqual(["late-2", "late-1"]);
    expect(r.cleared.map((m) => m.id)).toEqual(["cleared"]);
  });

  it("measures the books at the given date, never past it", () => {
    // A statement dated the 17th says nothing about the 20th. Including later
    // movements would report every one of them as something the bank missed —
    // the same class of bug as comparing a past count with today's balance.
    const r = reconciliationOf({
      account: "bank",
      asOf: "2026-09-17",
      movements: [
        mv({ id: "before", amountFils: 10000, occurredOn: "2026-09-16" }),
        mv({ id: "after", amountFils: 99000, occurredOn: "2026-09-20" }),
      ],
    });
    expect(r.bookBalanceFils).toBe(-10000);
    expect(r.outstanding.map((m) => m.id)).toEqual(["before"]);
  });

  it("treats a movement cleared on a later statement as outstanding now", () => {
    // The bank confirmed it in October. As at the September statement it had
    // not, and September's reconciliation has to say so or it will never
    // balance.
    const r = reconciliationOf({
      account: "bank",
      asOf: "2026-09-30",
      movements: [mv({ id: "oct", amountFils: 25000, clearedOn: "2026-10-31" })],
    });
    expect(r.clearedBalanceFils).toBe(0);
    expect(r.cleared).toHaveLength(0);
    expect(r.outstanding.map((m) => m.id)).toEqual(["oct"]);
    expect(r.outstandingNetFils).toBe(-25000);
  });

  it("ignores the other account rather than failing on it", () => {
    const r = reconciliationOf({
      account: "bank",
      asOf: "2026-09-17",
      movements: [
        mv({ id: "bank", amountFils: 10000 }),
        mv({ id: "till", amountFils: 90000, account: "register" }),
      ],
    });
    expect(r.bookBalanceFils).toBe(-10000);
    expect(r.outstanding.map((m) => m.id)).toEqual(["bank"]);
  });

  it("reads an empty account as zero, not as an error", () => {
    const r = reconciliationOf({
      account: "bank",
      asOf: "2026-09-17",
      movements: [],
    });
    expect(r.bookBalanceFils).toBe(0);
    expect(r.clearedBalanceFils).toBe(0);
    expect(r.outstandingNetFils).toBe(0);
  });
});

describe("unexplainedFils", () => {
  it("measures the statement against what the bank confirmed", () => {
    // NOT against the books. Against the books, every payment the bank has not
    // got round to showing reads as unexplained and the owner goes looking for
    // money that is not missing.
    expect(unexplainedFils(420000, 420000)).toBe(0);
  });

  it("names the live 171.771 BHD gap as what it was", () => {
    // 2026-09-17: the statement said 420.000 and the cleared set came to
    // 591.771. The 171.771 is a transaction the bank made and the books never
    // recorded — the "old brazil beans bill", whose own note explains only
    // 170.000 of it.
    expect(unexplainedFils(420000, 591771)).toBe(-171771);
    expect(unexplainedFils(420000, 591771) + 170000).toBe(-1771);
  });

  it("keeps the sign, so money in and money out read differently", () => {
    expect(unexplainedFils(500000, 420000)).toBe(80000);
    expect(unexplainedFils(420000, 500000)).toBe(-80000);
  });
});

describe("driftOf", () => {
  const signoff: BankReconciliation = {
    id: "r-1",
    account: "bank",
    asOf: "2026-09-17",
    statementBalanceFils: 420000,
    bookBalanceFils: 591771,
    clearedBalanceFils: 420000,
    unexplainedFils: 0,
    note: null,
    createdBy: "owner-1",
    createdAt: "2026-09-17T00:00:00Z",
    updatedAt: "2026-09-17T00:00:00Z",
  };

  it("is null while the sign-off still agrees with the books", () => {
    expect(
      driftOf(signoff, {
        bookBalanceFils: 591771,
        clearedBalanceFils: 420000,
      }),
    ).toBeNull();
  });

  it("reports a movement entered behind a completed reconciliation", () => {
    // Backdated before the statement date. The conclusion was reached on
    // numbers that no longer hold, and recomputing it quietly would erase
    // that.
    expect(
      driftOf(signoff, {
        bookBalanceFils: 591771 - 50000,
        clearedBalanceFils: 420000,
      }),
    ).toEqual({ bookDeltaFils: -50000, clearedDeltaFils: 0 });
  });

  it("reports a line un-ticked after the fact", () => {
    expect(
      driftOf(signoff, {
        bookBalanceFils: 591771,
        clearedBalanceFils: 420000 - 30000,
      }),
    ).toEqual({ bookDeltaFils: 0, clearedDeltaFils: -30000 });
  });
});
