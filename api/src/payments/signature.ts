// Webhook signature check, kept free of other imports so it can be unit-tested.
//
// Razorpay signs each webhook with HMAC-SHA256 over the RAW request body using
// the webhook secret, and sends the hex digest in X-Razorpay-Signature.
// Two details matter:
//   - Hash the exact bytes received. Parsing JSON and re-serialising it can
//     change spacing or key order and break the match.
//   - Compare in constant time (timingSafeEqual). A normal string compare stops
//     at the first differing character, and that timing difference can leak
//     how much of a forged signature is correct.
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyHmacSha256Hex(rawBody: Buffer, signature: string | null | undefined, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  const received = Buffer.from(signature.trim(), "utf8");
  // timingSafeEqual throws on different lengths, so check that first
  // (the length of a hex SHA-256 digest is public, so this leaks nothing).
  return expected.length === received.length && timingSafeEqual(expected, received);
}
