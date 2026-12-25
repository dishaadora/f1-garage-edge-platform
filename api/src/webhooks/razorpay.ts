// POST /api/webhooks/razorpay   (public: Razorpay's servers call it, not a browser)
//
// The ONLY place a contribution may become SUCCEEDED. The browser's checkout
// callback only means "the user finished the popup", which anyone can fake.
// After the database commit, handleWebhookEvent tells the notifier, and
// socket.io pushes the new status to the user's open tabs.
//
// Mounted BEFORE express.json(): the signature covers the exact raw bytes,
// so the body must not be parsed and re-serialised first.
import express, { Router } from "express";
import type { Pool } from "../db.js";
import type { Logger } from "../logger.js";
import type { ContributionNotifier } from "../payments/events.js";
import type { PaymentGateway } from "../payments/gateway.js";
import { handleWebhookEvent } from "../payments/service.js";

export function razorpayWebhookRouter(deps: {
  pool: Pool;
  gateway: PaymentGateway;
  notifier: ContributionNotifier;
  logger: Logger;
}): Router {
  const router = Router();

  router.post("/", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!deps.gateway.verifyWebhookSignature(rawBody, req.get("x-razorpay-signature") ?? null)) {
      return res.status(401).json({ error: "invalid signature" });
    }

    const eventId = req.get("x-razorpay-event-id");
    if (!eventId) return res.status(400).json({ error: "missing x-razorpay-event-id" });

    let event: { event?: unknown; payload?: unknown };
    try {
      event = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "body is not JSON" });
    }
    if (typeof event.event !== "string") return res.status(400).json({ error: "missing event type" });

    const result = await handleWebhookEvent(deps, { eventId, event: event.event, payload: event.payload });
    // 200 tells Razorpay "done, don't retry", also for events we ignore or
    // have seen before. Any thrown error becomes a 5xx and Razorpay retries
    // later; dedupe on eventId makes that safe.
    res.status(200).json({ ok: true, result });
  });

  return router;
}
