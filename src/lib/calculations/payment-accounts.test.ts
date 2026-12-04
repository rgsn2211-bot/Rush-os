import { describe, it, expect } from "vitest";
import {
  methodToAccount,
  accountLabel,
  methodOptionLabel,
  projectedBalanceFils,
  accountWouldOverdraw,
  wouldOverdrawRegister,
} from "./payment-accounts";

describe("methodToAccount", () => {
  it("routes only cash to the register", () => {
    expect(methodToAccount("Cash")).toBe("register");
    expect(methodToAccount("Bank transfer")).toBe("bank");
    expect(methodToAccount("Card")).toBe("bank");
    expect(methodToAccount("BenefitPay")).toBe("bank");
  });

  it("falls back to the bank for an unknown or missing method, never the till", () => {
    // Anything that is not cash settles through the bank. Defaulting the other
    // way is what took the register negative on 2026-09-26, so an unrecognised
    // method must never reach the register.
    expect(methodToAccount(undefined)).toBe("bank");
    expect(methodToAccount(null)).toBe("bank");
    expect(methodToAccount("")).toBe("bank");
    expect(methodToAccount("cash")).toBe("bank"); // case matters; not "Cash"
    expect(methodToAccount("Cheque")).toBe("bank");
  });
});

describe("labels", () => {
  it("names the account for the owner", () => {
    expect(accountLabel("register")).toBe("Register (cash)");
    expect(accountLabel("bank")).toBe("Bank account");
  });

  it("names the account the method draws from in every option", () => {
    // The old dropdown showed only the method, so nothing on screen said which
    // account would be debited.
    expect(methodOptionLabel("Cash")).toBe("Cash — from register");
    expect(methodOptionLabel("Bank transfer")).toBe(
      "Bank transfer — from bank",
    );
    expect(methodOptionLabel("BenefitPay")).toBe("BenefitPay — from bank");
  });
});

describe("projectedBalanceFils", () => {
  it("subtracts the payment from the account", () => {
    expect(projectedBalanceFils(55856, 99500)).toBe(-43644);
    expect(projectedBalanceFils(100000, 25000)).toBe(75000);
  });

  it("stays in whole fils", () => {
    // Money is integer fils end to end; no float arithmetic may creep in here.
    expect(Number.isInteger(projectedBalanceFils(55856, 99500))).toBe(true);
  });
});

describe("accountWouldOverdraw", () => {
  it("flags a register debit larger than the till holds", () => {
    // The real case: 99.500 BHD out of a till holding 55.856.
    expect(accountWouldOverdraw("register", 99500, 55856)).toBe(true);
  });

  it("does not flag a debit the till can cover", () => {
    expect(accountWouldOverdraw("register", 55856, 55856)).toBe(false);
    expect(accountWouldOverdraw("register", 1000, 55856)).toBe(false);
  });

  it("never flags the bank, which can genuinely be overdrawn", () => {
    expect(accountWouldOverdraw("bank", 500000, 55856)).toBe(false);
  });

  it("ignores a zero or negative amount, so an empty form is not a warning", () => {
    expect(accountWouldOverdraw("register", 0, -41429)).toBe(false);
    expect(accountWouldOverdraw("register", -5000, 0)).toBe(false);
  });

  it("flags any cash debit once the register is already negative", () => {
    // The till has been negative since 2026-09-26; every further cash payment
    // out of it deserves the same question.
    expect(accountWouldOverdraw("register", 1, -41429)).toBe(true);
  });
});

describe("wouldOverdrawRegister", () => {
  it("agrees with the account-keyed check for every method", () => {
    expect(wouldOverdrawRegister("Cash", 99500, 55856)).toBe(true);
    expect(wouldOverdrawRegister("Bank transfer", 99500, 55856)).toBe(false);
    expect(wouldOverdrawRegister(undefined, 99500, 55856)).toBe(false);
  });
});
