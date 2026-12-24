import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyHmacSha256Hex } from "./signature.js";

const secret = "test_webhook_secret";
const body = Buffer.from('{"event":"payment.captured","payload":{"payment":{"entity":{"id":"pay_1"}}}}');
const sign = (b: Buffer, s = secret) => createHmac("sha256", s).update(b).digest("hex");

describe("verifyHmacSha256Hex", () => {
  it("accepts the correct signature", () => {
    expect(verifyHmacSha256Hex(body, sign(body), secret)).toBe(true);
  });

  it("rejects a signature made with another secret", () => {
    expect(verifyHmacSha256Hex(body, sign(body, "attacker"), secret)).toBe(false);
  });

  it("rejects a body changed after signing, even only in whitespace", () => {
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 1));
    expect(verifyHmacSha256Hex(reformatted, sign(body), secret)).toBe(false);
  });

  it.each([null, undefined, "", "abc", "0".repeat(64)])("rejects signature %j", (sig) => {
    expect(verifyHmacSha256Hex(body, sig, secret)).toBe(false);
  });

  it("rejects everything when the secret is empty", () => {
    expect(verifyHmacSha256Hex(body, sign(body, ""), "")).toBe(false);
  });
});
