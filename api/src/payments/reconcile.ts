// Reconciliation: the safety net for lost webhooks.
//
// Webhooks are the source of truth, but they can fail to arrive (the API was
// down past Razorpay's retry window, a deploy dropped a request, a bug
// returned 500). Without this job such a contribution would stay PENDING
// forever even though the money moved.
//
// Plan (build step 6+): every few minutes, select PENDING contributions with
// an order id that are older than ~15 minutes, ask the gateway for the
// order's payments, and apply the same transitions the webhook handler would
// (through the same code path, so the rules can't drift apart), including the
// socket.io notification. Later this runs as a Kubernetes CronJob and exports
// a "stuck pending" metric for a Prometheus alert.
import type { Pool } from "../db.js";
import type { ContributionNotifier } from "./events.js";
import type { PaymentGateway } from "./gateway.js";
import { NotImplementedError } from "./service.js";

export const RECONCILE_AFTER_MINUTES = 15;

export async function reconcilePendingContributions(_deps: {
  pool: Pool;
  gateway: PaymentGateway;
  notifier: ContributionNotifier;
}): Promise<{ checked: number; fixed: number }> {
  throw new NotImplementedError("reconcilePendingContributions (step 6)");
}
