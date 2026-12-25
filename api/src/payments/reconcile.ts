// Reconciliation: the safety net for lost webhooks.
//
// Webhooks are the source of truth, but they can fail to arrive (the API was
// down past Razorpay's 24-hour retry window, a tunnel dropped, a bug returned
// 500 until it was fixed). Without this job such a contribution would stay
// PENDING forever even though the money moved.
//
// What it does: pick contributions that have a Razorpay order, are still
// PENDING or FAILED (a FAILED order can still be paid on a retry), and are
// older than a few minutes (so we don't race the webhook that is about to
// arrive). Ask Razorpay what happened to each order, and apply the answer
// through applyPaymentOutcome, the same code the webhook uses.
//
// Safe to run while webhooks arrive, and from several API replicas at once:
// applyPaymentOutcome locks the row and does nothing if the status already
// reflects the payment, so nothing can be counted twice.
import { withTransaction, type Pool } from "../db.js";
import type { Logger } from "../logger.js";
import type { ContributionNotifier } from "./events.js";
import type { GatewayPayment, PaymentGateway } from "./gateway.js";
import { applyPaymentOutcome, type PaymentFacts } from "./outcome.js";
import { notify } from "./service.js";

export const RECONCILE_AFTER_MINUTES = 15;
/** Older than this, a never-paid order is an abandoned checkout; stop asking. */
export const RECONCILE_LOOKBACK_DAYS = 3;
const BATCH_LIMIT = 100;

export interface ReconcileReport {
  checked: number;
  fixed: number;
  errors: number;
}

export async function reconcilePendingContributions(deps: {
  pool: Pool;
  gateway: PaymentGateway;
  notifier: ContributionNotifier;
  logger: Logger;
  olderThanMinutes?: number;
}): Promise<ReconcileReport> {
  const log = deps.logger.child({ job: "reconcile" });
  const { rows } = await deps.pool.query<{ razorpay_order_id: string }>(
    `SELECT razorpay_order_id FROM contributions
      WHERE status IN ('PENDING', 'FAILED')
        AND razorpay_order_id IS NOT NULL
        AND created_at <  NOW() - make_interval(mins => $1)
        AND created_at >= NOW() - make_interval(days => $2)
      ORDER BY created_at
      LIMIT $3`,
    [deps.olderThanMinutes ?? RECONCILE_AFTER_MINUTES, RECONCILE_LOOKBACK_DAYS, BATCH_LIMIT],
  );

  const report: ReconcileReport = { checked: rows.length, fixed: 0, errors: 0 };
  for (const { razorpay_order_id: orderId } of rows) {
    try {
      const facts = decide(orderId, await deps.gateway.fetchOrderPayments(orderId));
      if (!facts) continue; // nothing final yet (no attempt, or still authorising)
      const n = await withTransaction(deps.pool, (client) => applyPaymentOutcome(client, facts, log));
      if (n) {
        notify(deps.notifier, n, log);
        report.fixed++;
        log.warn({ orderId, status: n.update.status }, "reconciliation fixed a contribution (its webhook never arrived)");
      }
    } catch (err) {
      // One bad order (gateway timeout, unexpected data) must not stop the rest.
      report.errors++;
      log.error({ err, orderId }, "reconciliation failed for an order");
    }
  }
  if (report.checked > 0) log.info(report, "reconciliation run finished");
  return report;
}

/**
 * Turn the gateway's list of attempts into one outcome:
 * any captured attempt wins (that is the money); otherwise, if every attempt
 * failed, the latest failure; otherwise (no attempts, or one still in
 * progress) nothing to decide yet.
 */
export function decide(orderId: string, payments: GatewayPayment[]): PaymentFacts | null {
  const captured = payments.find((p) => p.status === "captured");
  const lastFailed = payments.length > 0 && payments.every((p) => p.status === "failed") ? payments.at(-1)! : null;
  const pick = captured ?? lastFailed;
  if (!pick) return null;
  return {
    paymentId: pick.id,
    orderId,
    outcome: pick === captured ? "captured" : "failed",
    amountPaise: pick.amountPaise,
    currency: pick.currency,
    method: pick.method,
    vpa: pick.vpa,
    errorDescription: pick.errorDescription,
  };
}
