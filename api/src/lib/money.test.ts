import { describe, expect, it } from "vitest";
import { InvalidAmountError, formatPaise, parseInrToPaise } from "./money.js";

describe("parseInrToPaise", () => {
  it.each([
    ["10", 1_000],
    ["100", 10_000],
    ["250.5", 25_050],
    ["1.005e3", null], // scientific notation rejected
    ["99999.99", 9_999_999],
    ["100000", 10_000_000],
    [" 500 ", 50_000],
    [1000, 100_000],
    [19.99, 1_999], // 19.99 * 100 = 1998.9999999999998 in floating point
  ])("%s -> %s paise", (input, expected) => {
    if (expected === null) expect(() => parseInrToPaise(input)).toThrow(InvalidAmountError);
    else expect(parseInrToPaise(input)).toBe(expected);
  });

  it.each(["9.99", "100000.01", "-50", "10.999", "", "abc", "1,000", "NaN"])("rejects %j", (input) => {
    expect(() => parseInrToPaise(input)).toThrow(InvalidAmountError);
  });

  it("rejects numbers that are not exact two-decimal values", () => {
    // 10 + 0.1 + 0.2 === 10.299999999999999 in JavaScript
    expect(() => parseInrToPaise(10 + 0.1 + 0.2)).toThrow(InvalidAmountError);
  });
});

describe("formatPaise", () => {
  it("uses Indian digit grouping", () => {
    expect(formatPaise(10_000_000)).toBe("₹1,00,000.00");
    expect(formatPaise(123_450)).toBe("₹1,234.50");
    expect(formatPaise(5)).toBe("₹0.05");
  });
});
