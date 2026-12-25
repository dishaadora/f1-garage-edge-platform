// /api/payments
//   POST /api/payments/orders   (profile)  { artifactSlug, amountInr, idempotencyKey }
//        -> what the browser needs to open Razorpay checkout
//
// REST naming: the resource is an order, so the endpoint is POST /orders
// (spec: /create-order). Response 201 for a new order, 200 when the same
// idempotency key returns an existing one.
//
// This does NOT mean anyone has paid. The contribution stays PENDING until
// Razorpay's signed webhook says the payment was captured.
import { Router } from "express";
import { z } from "zod";
import type { Pool } from "../db.js";
import { HttpError, requireProfile } from "../http/middleware.js";
import { InvalidAmountError, parseInrToPaise } from "../lib/money.js";
import type { PaymentGateway } from "./gateway.js";
import { GatewayError, IdempotencyConflictError, UnknownArtifactError, createOrder } from "./service.js";

const bodySchema = z.object({
  artifactSlug: z.string().regex(/^[a-z0-9-]{1,60}$/),
  amountInr: z.union([z.string(), z.number()]),
  idempotencyKey: z.string().uuid(),
});

export function paymentsRouter(deps: { pool: Pool; gateway: PaymentGateway; razorpayKeyId: string }): Router {
  const router = Router();

  router.post("/orders", requireProfile, async (req, res) => {
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "body must be { artifactSlug, amountInr, idempotencyKey (uuid) }");

    let amountPaise: number;
    try {
      amountPaise = parseInrToPaise(parsed.data.amountInr);
    } catch (err) {
      if (err instanceof InvalidAmountError) throw new HttpError(400, err.message);
      throw err;
    }

    let result;
    try {
      result = await createOrder(
        { pool: deps.pool, gateway: deps.gateway },
        {
          userId: req.session.userId!,
          artifactSlug: parsed.data.artifactSlug,
          amountPaise,
          idempotencyKey: parsed.data.idempotencyKey,
        },
      );
    } catch (err) {
      if (err instanceof UnknownArtifactError) throw new HttpError(404, err.message);
      if (err instanceof IdempotencyConflictError) throw new HttpError(409, err.message);
      // 502 Bad Gateway: our server is fine, the upstream one failed. Safe to
      // retry with the same idempotency key.
      if (err instanceof GatewayError) throw new HttpError(502, "the payment provider is unavailable; try again");
      throw err;
    }

    const identity = req.session.identity!;
    res.status(result.created ? 201 : 200).json({
      contributionId: result.contributionId,
      orderId: result.orderId,
      amountPaise: result.amountPaise,
      currency: result.currency,
      keyId: deps.razorpayKeyId, // public key id, safe for the browser
      prefill: { name: identity.name, email: identity.email },
    });
  });

  return router;
}
