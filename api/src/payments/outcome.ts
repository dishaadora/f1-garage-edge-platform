// Applying "what happened to a payment" to our ledger.
//
// Two callers, one rulebook: the webhook handler (Razorpay tells us) and
// reconciliation (we ask Razorpay because a webhook went missing) both end up
// here, so they can never disagree about what a captured or failed payment
// does to a contribution and to the totals.
//
// Must run inside a transaction (the caller's), because it locks the
// contribution row and changes three tables that have to move together:
// contributions.status, users.total_contributed_paise and the artifact totals.
import { recordArtifactFunding } from "../artifacts/repository.js";
import type { PoolClient } from "../db.js";
import type { Logger } from "../logger.js";
import { maskVpa } from "../lib/vpa.js";
import type { ContributionUpdate } from "./events.js";
import { assertTransition, type ContributionStatus } from "./state-machine.js";

/** The gateway-neutral facts about one payment attempt on one of our orders. */
export interface PaymentFacts {
  paymentId: string;
  orderId: string;
  outcome: "captured" | "failed";
  amountPaise: number;
  currency: string;
  method: string;
  vpa: string | null; // full VPA as the gateway sent it; only the masked form is stored
  errorDescription: string | null;
}

/** What to push over socket.io once the caller's transaction has committed. */
export interface PendingNotification {
  userId: string;
  update: ContributionUpdate;
}

interface LockedRow {
  id: string;
  user_id: string;
  artifact_id: string;
  amount_paise: string; // BIGINT arrives as a string
  status: ContributionStatus;
  razorpay_payment_id: string | null;
}

/**
 * Returns a notification when the contribution changed, or null when there
 * was nothing to do (unknown order, already applied, or held for review).
 * Never returns null for a change it made: the caller must announce every change.
 */
export async function applyPaymentOutcome(
  client: PoolClient,
  facts: PaymentFacts,
  log: Logger,
): Promise<PendingNotification | null> {
  const ctx = { orderId: facts.orderId, paymentId: facts.paymentId, outcome: facts.outcome };

  // FOR UPDATE: a second delivery of the same payment (or reconciliation
  // running at the same moment) waits here until this transaction ends, then
  // sees the new status and does nothing. Without the lock both could read
  // PENDING and count the money twice.
  const { rows } = await client.query<LockedRow>(
    `SELECT id, user_id, artifact_id, amount_paise, status, razorpay_payment_id
       FROM contributions WHERE razorpay_order_id = $1 FOR UPDATE`,
    [facts.orderId],
  );
  const row = rows[0];
  if (!row) {
    // Not one of ours (another app on the same Razorpay account, or a test
    // event from the dashboard). Acknowledge so Razorpay stops retrying.
    log.warn(ctx, "payment for an unknown order: ignored");
    return null;
  }
  const amountPaise = Number(row.amount_paise);

  if (facts.outcome === "captured") {
    if (row.status === "SUCCEEDED") {
      // The normal duplicate: payment.captured and order.paid both describe
      // the same payment. Already counted, nothing to do.
      if (row.razorpay_payment_id !== facts.paymentId) {
        // Two different payments captured on one order: real money we haven't
        // counted. Shouldn't happen with Razorpay orders; flag it for a human.
        log.error({ ...ctx, countedPaymentId: row.razorpay_payment_id }, "second captured payment on one order: needs manual review");
      }
      return null;
    }
    if (facts.amountPaise !== amountPaise || facts.currency !== "INR") {
      // The order fixes the amount, so this means tampering or a bug. Don't
      // count money we didn't expect; leave it PENDING and shout.
      log.error({ ...ctx, expected: amountPaise, got: facts.amountPaise, currency: facts.currency }, "captured amount does not match the order: left PENDING for manual review");
      return null;
    }
    if (facts.method !== "upi") {
      // Checkout only offers UPI, but the money has really moved, so refusing
      // to record it would make our ledger wrong. Record it and flag it.
      log.warn({ ...ctx, method: facts.method }, "captured payment was not UPI");
    }

    assertTransition(row.status, "SUCCEEDED"); // PENDING or FAILED (payer retried on the same order)
    const { rows: updated } = await client.query<{ updated_at: Date }>(
      `UPDATE contributions
          SET status = 'SUCCEEDED', razorpay_payment_id = $2, upi_vpa = $3, failure_reason = NULL,
              metadata = metadata || jsonb_build_object('method', $4::text), updated_at = NOW()
        WHERE id = $1
        RETURNING updated_at`,
      [row.id, facts.paymentId, maskVpa(facts.vpa), facts.method],
    );
    await client.query(
      `UPDATE users SET total_contributed_paise = total_contributed_paise + $2, updated_at = NOW() WHERE id = $1`,
      [row.user_id, amountPaise],
    );
    await recordArtifactFunding(client, row.artifact_id, amountPaise);

    log.info({ ...ctx, contributionId: row.id, amountPaise }, "contribution SUCCEEDED");
    return notification(row, "SUCCEEDED", null, facts.orderId, updated[0]!.updated_at);
  }

  // outcome === "failed"
  if (row.status === "SUCCEEDED") {
    // An earlier attempt failed but a later one succeeded, and the failure
    // event arrived late. SUCCEEDED is final.
    log.info(ctx, "failure for an order that already succeeded: ignored");
    return null;
  }
  // PENDING -> FAILED, or FAILED -> FAILED for a further failed attempt (only
  // the reason changes; not a status transition, so no assertTransition).
  if (row.status !== "FAILED") assertTransition(row.status, "FAILED");
  const reason = facts.errorDescription ?? "payment failed";
  const { rows: updated } = await client.query<{ updated_at: Date }>(
    `UPDATE contributions SET status = 'FAILED', failure_reason = $2, updated_at = NOW()
      WHERE id = $1 RETURNING updated_at`,
    [row.id, reason],
  );
  log.info({ ...ctx, contributionId: row.id }, "contribution FAILED");
  return notification(row, "FAILED", reason, facts.orderId, updated[0]!.updated_at);
}

function notification(
  row: LockedRow,
  status: ContributionStatus,
  failureReason: string | null,
  orderId: string,
  updatedAt: Date,
): PendingNotification {
  return {
    userId: row.user_id,
    update: {
      contributionId: row.id,
      razorpayOrderId: orderId,
      status,
      amountPaise: Number(row.amount_paise),
      failureReason,
      updatedAt: updatedAt.toISOString(),
    },
  };
}
