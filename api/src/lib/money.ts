// Money is an integer number of paise everywhere in this app (100 paise = Rs 1).
//
// Why not Math.round(amountInr * 100) as the spec suggests? Floating point
// can't represent most decimals exactly, so the multiply can land a hair off
// (e.g. 1.005 * 100 = 100.49999...). Parsing the decimal STRING into rupees and
// paise is exact, and it rejects inputs like "10.999" instead of silently
// rounding someone's money.

export const MIN_PAISE = 1_000; // Rs 10
export const MAX_PAISE = 10_000_000; // Rs 1,00,000

export class InvalidAmountError extends Error {}

const INR_PATTERN = /^\d{1,7}(\.\d{1,2})?$/;

export function parseInrToPaise(input: string | number): number {
  const text = typeof input === "number" ? String(input) : input.trim();
  if (!INR_PATTERN.test(text)) {
    throw new InvalidAmountError("amount must be a rupee value with at most 2 decimal places");
  }
  const [rupees, fraction = ""] = text.split(".");
  const paise = Number(rupees) * 100 + Number(fraction.padEnd(2, "0"));
  if (paise < MIN_PAISE || paise > MAX_PAISE) {
    throw new InvalidAmountError(`amount must be between ${formatPaise(MIN_PAISE)} and ${formatPaise(MAX_PAISE)}`);
  }
  return paise;
}

/** 123450 -> "₹1,234.50" (Indian digit grouping), using integer maths only. */
export function formatPaise(paise: number): string {
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  const rupees = Math.trunc(abs / 100);
  const rest = String(abs % 100).padStart(2, "0");
  return `${sign}₹${rupees.toLocaleString("en-IN")}.${rest}`;
}
