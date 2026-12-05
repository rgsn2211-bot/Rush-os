import { describe, it, expect } from "vitest";
import { firstValidationMessage } from "./validation-message";

const FALLBACK = "Failed to save";

describe("firstValidationMessage", () => {
  it("shows a field issue, which every form used to drop", () => {
    // What `purchaseCreateSchema` returns for a zero cost: the issue is on
    // items[0].unitCostFils, so flatten() files it under `items`.
    const error = {
      formErrors: [],
      fieldErrors: {
        items: ["Enter the cost, or tick 'received free of charge' if it really was free."],
      },
    };
    expect(firstValidationMessage(error, FALLBACK)).toMatch(/Enter the cost/);
  });

  it("prefers a form-level issue, which is about the submission as a whole", () => {
    const error = {
      formErrors: ["Add at least one item"],
      fieldErrors: { items: ["Required"] },
    };
    expect(firstValidationMessage(error, FALLBACK)).toBe("Add at least one item");
  });

  it("passes through a plain sentence from a service", () => {
    expect(
      firstValidationMessage("A purchase cannot be paid for 0.000 BHD.", FALLBACK),
    ).toMatch(/0\.000/);
  });

  it("skips empty buckets rather than showing a blank message", () => {
    const error = { formErrors: [], fieldErrors: { items: [], supplierId: ["Bad id"] } };
    expect(firstValidationMessage(error, FALLBACK)).toBe("Bad id");
  });

  it("falls back when there is nothing to say", () => {
    expect(firstValidationMessage(undefined, FALLBACK)).toBe(FALLBACK);
    expect(firstValidationMessage({}, FALLBACK)).toBe(FALLBACK);
    expect(firstValidationMessage({ formErrors: [], fieldErrors: {} }, FALLBACK)).toBe(FALLBACK);
    expect(firstValidationMessage("   ", FALLBACK)).toBe(FALLBACK);
  });
});
