import { describe, expect, it } from "vitest";
import { parseRazorpayEvent } from "./razorpay-events.js";

const entity = {
  id: "pay_1",
  order_id: "order_1",
  amount: 50_000,
  currency: "INR",
  method: "upi",
  vpa: "dora.d@okhdfc",
  email: "fan@example.com", // present in real payloads; must not survive parsing
  contact: "+919999999999",
  error_description: null,
};

describe("parseRazorpayEvent", () => {
  it.each([
    ["payment.captured", "captured"],
    ["order.paid", "captured"],
    ["payment.failed", "failed"],
  ])("%s -> %s", (event, outcome) => {
    const res = parseRazorpayEvent(event, { payment: { entity } });
    expect(res).toEqual({
      kind: "payment",
      facts: {
        paymentId: "pay_1",
        orderId: "order_1",
        outcome,
        amountPaise: 50_000,
        currency: "INR",
        method: "upi",
        vpa: "dora.d@okhdfc",
        errorDescription: null,
      },
    });
  });

  it("reads the VPA from the newer upi.vpa field", () => {
    const res = parseRazorpayEvent("payment.captured", { payment: { entity: { ...entity, vpa: null, upi: { vpa: "new@ybl" } } } });
    expect(res.kind === "payment" && res.facts.vpa).toBe("new@ybl");
  });

  it("keeps the failure reason", () => {
    const res = parseRazorpayEvent("payment.failed", { payment: { entity: { ...entity, error_description: "Payment was declined" } } });
    expect(res.kind === "payment" && res.facts.errorDescription).toBe("Payment was declined");
  });

  it("ignores events we don't handle", () => {
    expect(parseRazorpayEvent("payment.authorized", { payment: { entity } }).kind).toBe("ignored");
    expect(parseRazorpayEvent("refund.created", {}).kind).toBe("ignored");
  });

  it("ignores payments that aren't attached to an order", () => {
    expect(parseRazorpayEvent("payment.captured", { payment: { entity: { ...entity, order_id: null } } }).kind).toBe("ignored");
  });

  it.each([
    ["no payload", undefined],
    ["no entity", { payment: {} }],
    ["amount as a string", { payment: { entity: { ...entity, amount: "50000" } } }],
    ["fractional amount", { payment: { entity: { ...entity, amount: 500.5 } } }],
  ])("reports a malformed payload: %s", (_name, payload) => {
    expect(parseRazorpayEvent("payment.captured", payload).kind).toBe("malformed");
  });
});
