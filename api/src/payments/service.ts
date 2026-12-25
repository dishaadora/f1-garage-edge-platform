// Payment business logic. Routes stay thin (parse, authenticate, call this);
// everything that decides what happens to money lives here and in outcome.ts.
import { getArtifactIdBySlug } from "../artifacts/repository.js";
import { withTransaction, type Pool } from "../db.js";
import type { Logger } from "../logger.js";
import type { ContributionNotifier } from "./events.js";
import type { PaymentGateway } from "./gateway.js";
import { applyPaymentOutcome, type PendingNotification } from "./outcome.js";
import { parseRazorpayEvent } from "./razorpay-events.js";
import type { ContributionStatus } from "./state-machine.js";

// Typed errors, mapped to HTTP statuses in routes.ts (the service knows
// nothing about HTTP).
export class UnknownArtifactError extends Error {
  constructor(slug: string) {
    super(`no artifact "${slug}"`);
  }
}
export class IdempotencyConflictError extends Error {}
export class GatewayError extends Error {}

export interface CreateOrderRequest {
  userId: string;
  artifactSlug: string;
  amountPaise: number;
  idempotencyKey: string;
}

export interface CreateOrderResult {
  contributionId: string;
  orderId: string;
  amountPaise: number;
  currency: "INR";
  /** false when the idempotency key returned an order that already existed */
  created: boolean;
}

interface KeyedRow {
  id: string;
  user_id: string;
  artifact_id: string;
  amount_paise: string;
  status: ContributionStatus;
  razorpay_order_id: string | null;
}

/**
 * Creates (or returns) the Razorpay order for one contribution attempt.
 *
 * The browser makes a fresh idempotency key (a UUID) each time the user opens
 * the contribute dialog and sends the same key on every retry of that click
 * (double-click, network timeout, refresh). So one key = one contribution =
 * at most one Razorpay order, however often the request arrives.
 *
 * 1. INSERT the PENDING row, claiming the key (ON CONFLICT DO NOTHING).
 *    Committed on its own, so the attempt is on record even if step 2 fails.
 * 2. In a transaction, lock the row (FOR UPDATE) and check the key really
 *    belongs to this user, amount and artifact.
 * 3. Already has an order id -> return it. Otherwise ask Razorpay for an
 *    order and store its id.
 *
 * Why the lock is held across the Razorpay call: two simultaneous requests
 * with the same key would otherwise both see "no order yet" and create two
 * Razorpay orders. With the lock, the second waits (~300 ms) and then finds
 * the first one's order. The cost is one pooled connection held during the
 * call; acceptable at this scale, and the call has the SDK's timeout.
 * If Razorpay fails, the transaction rolls back, the row stays PENDING with
 * no order id, and a retry with the same key resumes at step 3.
 */
export async function createOrder(
  deps: { pool: Pool; gateway: PaymentGateway },
  req: CreateOrderRequest,
): Promise<CreateOrderResult> {
  const artifactId = await getArtifactIdBySlug(deps.pool, req.artifactSlug);
  if (!artifactId) throw new UnknownArtifactError(req.artifactSlug);

  await deps.pool.query(
    `INSERT INTO contributions (user_id, artifact_id, amount_paise, idempotency_key)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [req.userId, artifactId, req.amountPaise, req.idempotencyKey],
  );

  return withTransaction(deps.pool, async (client) => {
    const { rows } = await client.query<KeyedRow>(
      `SELECT id, user_id, artifact_id, amount_paise, status, razorpay_order_id
         FROM contributions WHERE idempotency_key = $1 FOR UPDATE`,
      [req.idempotencyKey],
    );
    const row = rows[0];
    if (!row) throw new Error("contribution row vanished after insert"); // nothing deletes rows; a bug if seen

    // A reused key must describe the same request, or it is a client bug (or
    // someone replaying another user's key): refuse rather than guess.
    if (row.user_id !== req.userId || row.artifact_id !== artifactId || Number(row.amount_paise) !== req.amountPaise) {
      throw new IdempotencyConflictError("this idempotency key was already used for a different contribution");
    }
    if (row.status !== "PENDING") {
      throw new IdempotencyConflictError(`this contribution is already ${row.status}; start a new one`);
    }
    if (row.razorpay_order_id) {
      return { contributionId: row.id, orderId: row.razorpay_order_id, amountPaise: req.amountPaise, currency: "INR", created: false };
    }

    let order;
    try {
      order = await deps.gateway.createOrder({
        amountPaise: req.amountPaise,
        receipt: req.idempotencyKey, // 36 chars; Razorpay allows 40
        // Shown in the Razorpay dashboard. Ids only: no name, email or VPA.
        notes: { contribution_id: row.id, artifact: req.artifactSlug },
      });
    } catch (err) {
      throw new GatewayError(`payment gateway could not create the order: ${(err as Error).message ?? err}`);
    }
    if (order.amountPaise !== req.amountPaise) {
      throw new GatewayError(`gateway order amount ${order.amountPaise} differs from requested ${req.amountPaise}`);
    }

    await client.query(`UPDATE contributions SET razorpay_order_id = $2, updated_at = NOW() WHERE id = $1`, [row.id, order.id]);
    return { contributionId: row.id, orderId: order.id, amountPaise: req.amountPaise, currency: "INR", created: true };
  });
}

export interface WebhookEvent {
  eventId: string;
  event: string; // e.g. "payment.captured"
  payload: unknown;
}

export type WebhookResult = "applied" | "no-change" | "duplicate" | "ignored" | "malformed";

/**
 * Applies one signed, parsed webhook. Inside one transaction:
 * 1. INSERT the event id into webhook_events; if it is already there, this
 *    is a redelivery: stop (counted once, however often Razorpay sends it).
 * 2. Apply the payment outcome (outcome.ts): lock the row, check the amount,
 *    move the status, add to the user and artifact totals.
 * After COMMIT, and never before (a rolled-back change must not be announced):
 * 3. Push the new status over socket.io.
 *
 * Any thrown error rolls everything back, including the event id, and
 * becomes a 500, so Razorpay retries and the retry gets a clean second try.
 */
export async function handleWebhookEvent(
  deps: { pool: Pool; notifier: ContributionNotifier; logger: Logger },
  event: WebhookEvent,
): Promise<WebhookResult> {
  const log = deps.logger.child({ webhookEventId: event.eventId, event: event.event });
  const parsed = parseRazorpayEvent(event.event, event.payload);

  const result = await withTransaction(deps.pool, async (client): Promise<WebhookResult | PendingNotification> => {
    const orderId = parsed.kind === "payment" ? parsed.facts.orderId : null;
    const inserted = await client.query(
      `INSERT INTO webhook_events (event_id, event_type, razorpay_order_id)
       VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING`,
      [event.eventId, event.event, orderId],
    );
    if (inserted.rowCount === 0) return "duplicate";

    if (parsed.kind === "ignored") return "ignored";
    if (parsed.kind === "malformed") {
      // Signed by Razorpay, so not an attack, but a shape we don't understand.
      // Retrying won't change the payload, so acknowledge it; reconciliation
      // will still settle the order by asking Razorpay directly.
      log.error({ problems: parsed.reason }, "webhook payload not understood");
      return "malformed";
    }
    return (await applyPaymentOutcome(client, parsed.facts, log)) ?? "no-change";
  });

  if (typeof result === "string") {
    log.debug({ result }, "webhook handled");
    return result;
  }
  notify(deps.notifier, result, log);
  return "applied";
}

/** Push after commit. A socket problem must not fail a change that is already saved. */
export function notify(notifier: ContributionNotifier, n: PendingNotification, log: Logger): void {
  try {
    notifier.contributionUpdated(n.userId, n.update);
  } catch (err) {
    log.error({ err, contributionId: n.update.contributionId }, "socket.io notification failed (change is saved)");
  }
}
