// Payment business logic. Routes stay thin (parse, authenticate, call this);
// everything that decides what happens to money lives here.
//
// Boilerplate: signatures and the intended steps are fixed; bodies come in
// build step 4. Each step list is the contract the implementation must meet.
import type { Pool } from "../db.js";
import type { ContributionNotifier } from "./events.js";
import type { PaymentGateway } from "./gateway.js";

export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`not implemented yet: ${what}`);
  }
}

export interface CreateOrderRequest {
  userId: string;
  amountPaise: number;
  idempotencyKey: string;
}

export interface CreateOrderResult {
  orderId: string;
  amountPaise: number;
  currency: "INR";
  /** false when the idempotency key returned an existing order */
  created: boolean;
}

/**
 * 1. INSERT a PENDING contribution with the idempotency key
 *    (ON CONFLICT (idempotency_key) DO NOTHING RETURNING ...).
 * 2. If the key already existed: a different user -> 409; PENDING with an
 *    order id -> return that order (created: false); SUCCEEDED/FAILED -> 409
 *    with that status.
 * 3. Otherwise call gateway.createOrder (receipt = idempotency key) and
 *    UPDATE the row with razorpay_order_id.
 *    If the gateway call fails, the row stays PENDING with no order id; a
 *    retry with the same key resumes at this step.
 */
export async function createOrder(
  _deps: { pool: Pool; gateway: PaymentGateway },
  _req: CreateOrderRequest,
): Promise<CreateOrderResult> {
  throw new NotImplementedError("createOrder (step 4)");
}

export interface WebhookEvent {
  eventId: string;
  event: string; // e.g. "payment.captured"
  payload: unknown;
}

/**
 * Inside one transaction:
 * 1. INSERT INTO webhook_events; on duplicate event_id -> already handled, return.
 * 2. payment.captured: SELECT ... FOR UPDATE by order id; check amount, currency
 *    and method === "upi"; assertTransition(status, SUCCEEDED); store masked VPA;
 *    add amount to users.total_contributed_paise and, with
 *    recordArtifactFunding, to the artifact's funding_raised_paise /
 *    highest_contribution_paise.
 * 3. payment.failed: PENDING -> FAILED with error_description.
 * 4. No refunds: SUCCEEDED is final, so refund events are not subscribed to.
 * Unknown order ids are logged and acknowledged, so Razorpay stops retrying.
 * After COMMIT (never before: a rolled-back change must not be announced):
 * 5. notifier.contributionUpdated(userId, update)  -> socket.io push.
 */
export async function handleWebhookEvent(
  _deps: { pool: Pool; notifier: ContributionNotifier },
  _event: WebhookEvent,
): Promise<void> {
  throw new NotImplementedError("handleWebhookEvent (step 4)");
}
