import { describe, expect, it } from "vitest";
import { CONTRIBUTION_STATUSES, InvalidTransitionError, assertTransition, canTransition } from "./state-machine.js";

describe("contribution state machine", () => {
  const allowed = new Set(["PENDING>SUCCEEDED", "PENDING>FAILED", "FAILED>SUCCEEDED"]);

  // Check every one of the 16 (from, to) pairs, so adding a transition by
  // accident makes this test fail.
  for (const from of CONTRIBUTION_STATUSES) {
    for (const to of CONTRIBUTION_STATUSES) {
      const expected = allowed.has(`${from}>${to}`);
      it(`${from} -> ${to} is ${expected ? "allowed" : "rejected"}`, () => {
        expect(canTransition(from, to)).toBe(expected);
      });
    }
  }

  it("throws a typed error for an illegal change", () => {
    expect(() => assertTransition("REFUNDED", "SUCCEEDED")).toThrow(InvalidTransitionError);
  });
});
