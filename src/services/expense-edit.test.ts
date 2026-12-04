import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeFakeDb, type FakeDb } from "@/test-stubs/fake-supabase";
import { updateExpense, removeExpense, expenseMovementReason } from "./money";

const OWNER = "owner-1";
const EXPENSE_ID = "e1111111-1111-1111-1111-111111111111";
const db = (f: FakeDb) => f as unknown as SupabaseClient;

/**
 * These assert what the service DECIDES and hands to the database: the account,
 * the total in fils, the reason text, the line shape. What the database then DOES
 * — the four writes being all-or-nothing, and RLS still applying — is proved
 * against a real Postgres in `supabase/tests/expense_edit.sql`, because no
 * in-memory stub can demonstrate a transaction.
 */
function seed() {
  return makeFakeDb({
    expenses: [
      {
        id: EXPENSE_ID,
        recognised_on: "2026-09-26",
        due_on: null,
        paid_on: "2026-09-26",
        method: "Cash",
        account: "register",
        note: null,
        total_fils: 99500,
        created_by: OWNER,
      },
    ],
    expense_lines: [
      {
        id: "l-1",
        expense_id: EXPENSE_ID,
        category: "Utilities",
        amount_fils: 99500,
        description: "Electricity",
      },
    ],
    // The movement the expense posted, so a test can show it is NOT deleted
    // through the table API.
    cash_movements: [
      {
        id: "m-1",
        direction: "out",
        reason: "Expense — Cash",
        amount_fils: 99500,
        method: "Cash",
        occurred_on: "2026-09-26",
        affects_pl: true,
        account: "register",
        source_type: "expense",
        source_id: EXPENSE_ID,
        created_by: OWNER,
      },
    ],
  });
}

const rpcArgs = (f: FakeDb) => {
  const call = f.rpcCalls.find((c) => c.fn === "update_expense_with_movement");
  expect(call, "the edit must go through the atomic Postgres function").toBeTruthy();
  return call!.args;
};

describe("updateExpense", () => {
  it("routes a Cash → Bank transfer correction to the bank", async () => {
    // The 2026-09-26 case: an electricity bill saved as Cash that really went
    // out of the bank. Correcting the method must move the money, not just the
    // label.
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Bank transfer",
        lines: [{ category: "Utilities", amountBhd: 99.5 }],
      },
      OWNER,
    );

    const args = rpcArgs(f);
    expect(args.p_method).toBe("Bank transfer");
    expect(args.p_account).toBe("bank");
    expect(args.p_expense_id).toBe(EXPENSE_ID);
    expect(args.p_actor).toBe(OWNER);
  });

  it("routes a Bank transfer → Cash correction to the register", async () => {
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Cash",
        lines: [{ category: "Utilities", amountBhd: 99.5 }],
      },
      OWNER,
    );

    expect(rpcArgs(f).p_account).toBe("register");
  });

  it("sends an unrecognised method to the bank, never the till", async () => {
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Cheque",
        lines: [{ category: "Utilities", amountBhd: 10 }],
      },
      OWNER,
    );

    expect(rpcArgs(f).p_account).toBe("bank");
  });

  it("converts BHD to whole fils and totals the lines", async () => {
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-10-01",
        paidOn: "2026-10-01",
        method: "Cash",
        note: "split receipt",
        lines: [
          { category: "Utilities", amountBhd: 0.001 },
          { category: "Other", amountBhd: 12.345, description: "bits" },
        ],
      },
      OWNER,
    );

    const args = rpcArgs(f);
    // 0.001 + 12.345 BHD = 12.346 BHD = 12,346 fils, exactly. Totalling in BHD
    // first would give 12.345999999999998 and round wrong.
    expect(args.p_total_fils).toBe(12346);
    expect(Number.isInteger(args.p_total_fils)).toBe(true);
    expect(args.p_lines).toEqual([
      { category: "Utilities", amount_fils: 1, description: null },
      { category: "Other", amount_fils: 12345, description: "bits" },
    ]);
    expect(args.p_note).toBe("split receipt");
    expect(args.p_recognised_on).toBe("2026-10-01");
  });

  it("gives the rebuilt movement the same reason text a new expense gets", async () => {
    // Create and edit must not drift apart, or the Cash Log would show two
    // different descriptions for the same kind of payment.
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "BenefitPay",
        lines: [{ category: "Other", amountBhd: 5 }],
      },
      OWNER,
    );

    expect(rpcArgs(f).p_movement_reason).toBe(
      expenseMovementReason("BenefitPay"),
    );
    expect(rpcArgs(f).p_movement_reason).toBe("Expense — BenefitPay");
  });

  it("passes a missing note through as null rather than an empty string", async () => {
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Cash",
        lines: [{ category: "Other", amountBhd: 1 }],
      },
      OWNER,
    );

    expect(rpcArgs(f).p_note).toBeNull();
  });

  it("surfaces a database refusal instead of reporting success", async () => {
    const f = seed();
    f.failRpc("update_expense_with_movement", "Expense not found");

    await expect(
      updateExpense(
        db(f),
        EXPENSE_ID,
        {
          recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
          method: "Cash",
          lines: [{ category: "Other", amountBhd: 1 }],
        },
        OWNER,
      ),
    ).rejects.toMatchObject({ message: "Expense not found" });
  });

  it("dates the movement on paid_on, not on the period it belongs to", async () => {
    // The arrears case: August's bill, paid in November. The cost belongs to
    // August; the cash left in November. Backdating the payment into the
    // expense period would falsify the cash ledger.
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-08-01",
        dueOn: "2026-08-05",
        paidOn: "2026-11-09",
        method: "Bank transfer",
        lines: [{ category: "Rent", amountBhd: 250 }],
      },
      OWNER,
    );

    const args = rpcArgs(f);
    expect(args.p_recognised_on).toBe("2026-08-01");
    expect(args.p_due_on).toBe("2026-08-05");
    expect(args.p_paid_on).toBe("2026-11-09");
  });

  it("passes a null paid_on through, so an unpaid expense posts no movement", async () => {
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-12-01",
        dueOn: "2026-12-15",
        paidOn: null,
        method: "Bank transfer",
        lines: [{ category: "Rent", amountBhd: 250 }],
      },
      OWNER,
    );

    expect(rpcArgs(f).p_paid_on).toBeNull();
    expect(rpcArgs(f).p_due_on).toBe("2026-12-15");
  });

  it("treats an omitted paid_on as unpaid rather than as today", async () => {
    // Guessing a payment date would invent a cash movement that never happened.
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-12-01",
        method: "Bank transfer",
        lines: [{ category: "Rent", amountBhd: 250 }],
      },
      OWNER,
    );

    expect(rpcArgs(f).p_paid_on).toBeNull();
    expect(rpcArgs(f).p_due_on).toBeNull();
  });

  it("does only one write call, so the operation cannot half-apply", async () => {
    // If this ever becomes two or more calls, atomicity is gone: the point of
    // routing through the Postgres function is that there is exactly one.
    const f = seed();

    await updateExpense(
      db(f),
      EXPENSE_ID,
      {
        recognisedOn: "2026-09-26",
        paidOn: "2026-09-26",
        method: "Cash",
        lines: [{ category: "Other", amountBhd: 1 }],
      },
      OWNER,
    );

    expect(f.rpcCalls).toHaveLength(1);
  });
});

describe("removeExpense — deleting one leaves a record", () => {
  it("asks for the audited delete, naming who did it", async () => {
    const f = seed();

    await removeExpense(db(f), EXPENSE_ID, OWNER);

    // One call, so the movement cannot be deleted while the expense survives.
    expect(f.rpcCalls).toEqual([
      {
        fn: "delete_expense_with_audit",
        args: { p_expense_id: EXPENSE_ID, p_actor: OWNER },
      },
    ]);
  });

  it("does not delete through the table API", async () => {
    // The old path deleted the movements and then the expense as two separate
    // requests, recorded nothing, and cascaded the expense's history away.
    const f = seed();

    await removeExpense(db(f), EXPENSE_ID, OWNER);

    expect(f.tables.expenses).toHaveLength(1);
    expect(f.tables.cash_movements).toHaveLength(1);
  });

  it("surfaces a refusal rather than reporting a delete that did not happen", async () => {
    const f = seed();
    f.failRpc("delete_expense_with_audit", "Expense not found");

    await expect(removeExpense(db(f), EXPENSE_ID, OWNER)).rejects.toThrow(
      /not found/i,
    );
  });
});
