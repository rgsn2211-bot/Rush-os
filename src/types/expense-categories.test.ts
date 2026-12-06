import { describe, it, expect } from "vitest";
import { EXPENSE_CATEGORIES, RECURRING_TYPES } from "./money";

/**
 * Guards the merge done in B5-3: manual expenses and recurring costs share one
 * category vocabulary. `markRecurringPaid` copies a recurring cost's
 * `cost_type` into `expense_lines.category`, so two lists mean the expenses
 * table holds values the expense form cannot show, offer or correct.
 */
describe("expense category vocabulary", () => {
  it("is one list, not two", () => {
    expect(RECURRING_TYPES).toBe(EXPENSE_CATEGORIES);
  });

  it("covers every category recurring costs can write", () => {
    // The old RECURRING_TYPES, which markRecurringPaid writes into
    // expense_lines.category. All five must be selectable in the expense form
    // or audit finding A3 (a salary filed as Rent) cannot be corrected there.
    for (const t of [
      "Rent",
      "Salaries",
      "Supplier",
      "Subscription",
      "Installment",
    ]) {
      expect(EXPENSE_CATEGORIES).toContain(t);
    }
  });

  it("covers every category the manual expense form used to offer", () => {
    for (const c of [
      "Utilities",
      "Maintenance",
      "Cleaning",
      "Marketing",
      "Transport",
      "Other",
    ]) {
      expect(EXPENSE_CATEGORIES).toContain(c);
    }
  });

  it("has no duplicates", () => {
    expect(new Set(EXPENSE_CATEGORIES).size).toBe(EXPENSE_CATEGORIES.length);
  });

  it("keeps Rent first, so the recurring form's default is unchanged", () => {
    // RECURRING_TYPES[0] was "Rent" before the merge and the recurring form
    // seeds its dropdown from index 0. Reordering this list silently changes
    // what a new recurring cost is categorised as.
    expect(EXPENSE_CATEGORIES[0]).toBe("Rent");
  });

  it("keeps Other last, as the fallback rather than a first-choice default", () => {
    expect(EXPENSE_CATEGORIES[EXPENSE_CATEGORIES.length - 1]).toBe("Other");
  });
});
