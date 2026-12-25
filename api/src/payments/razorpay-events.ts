// Reading Razorpay webhook payloads. Pure functions, no I/O, so the parsing
// rules are unit-tested on their own (razorpay-events.test.ts).
//
// Events we act on (subscribe to these in the Razorpay dashboard):
//   payment.captured -> the money is ours: SUCCEEDED
//   order.paid       -> same meaning, sent alongside payment.captured;
//                       handling both is harmless (the second is a no-op) and
//                       covers us if one of them is not subscribed
//   payment.failed   -> one attempt failed: FAILED (the payer may retry on
//                       the same order, which can still end SUCCEEDED)
// Everything else (payment.authorized, refunds, ...) is acknowledged and ignored.
import { z } from "zod";
import type { PaymentFacts } from "./outcome.js";

const OUTCOME_BY_EVENT: Record<string, PaymentFacts["outcome"]> = {
  "payment.captured": "captured",
  "order.paid": "captured",
  "payment.failed": "failed",
};

// Only the fields we use. zod drops the rest (card details, contact, email...),
// so nothing else from the payload can leak further into the app.
const paymentEntity = z.object({
  id: z.string().min(1),
  order_id: z.string().nullish(),
  amount: z.number().int().nonnegative(),
  currency: z.string(),
  method: z.string(),
  vpa: z.string().nullish(),
  upi: z.object({ vpa: z.string().nullish() }).nullish(), // newer payloads nest the VPA here
  error_description: z.string().nullish(),
});
const payloadSchema = z.object({ payment: z.object({ entity: paymentEntity }) });

export type ParsedEvent =
  | { kind: "payment"; facts: PaymentFacts }
  | { kind: "ignored"; reason: string }
  | { kind: "malformed"; reason: string };

export function parseRazorpayEvent(event: string, payload: unknown): ParsedEvent {
  const outcome = OUTCOME_BY_EVENT[event];
  if (!outcome) return { kind: "ignored", reason: `event ${event} is not handled` };

  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return { kind: "malformed", reason: parsed.error.issues.map((i) => i.path.join(".")).join(", ") };

  const p = parsed.data.payment.entity;
  // A payment made without one of our orders (e.g. a payment link) is not ours.
  if (!p.order_id) return { kind: "ignored", reason: "payment has no order id" };

  return {
    kind: "payment",
    facts: {
      paymentId: p.id,
      orderId: p.order_id,
      outcome,
      amountPaise: p.amount,
      currency: p.currency,
      method: p.method,
      vpa: p.upi?.vpa ?? p.vpa ?? null,
      errorDescription: p.error_description ?? null,
    },
  };
}
