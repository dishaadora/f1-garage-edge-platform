import { describe, expect, it } from "vitest";
import { maskVpa } from "./vpa.js";

describe("maskVpa", () => {
  it.each([
    ["dora.d@okhdfc", "do***@okhdfc"],
    ["ab@ybl", "a***@ybl"],
    ["x@upi", "x***@upi"],
    ["success@razorpay", "su***@razorpay"],
  ])("%s -> %s", (input, expected) => {
    expect(maskVpa(input)).toBe(expected);
  });

  it("keeps nothing of a value that isn't a VPA", () => {
    expect(maskVpa("not-a-vpa")).toBe("***");
    expect(maskVpa("@ybl")).toBe("***");
  });

  it("passes through a missing VPA as null", () => {
    expect(maskVpa(null)).toBeNull();
    expect(maskVpa(undefined)).toBeNull();
    expect(maskVpa("")).toBeNull();
  });
});
