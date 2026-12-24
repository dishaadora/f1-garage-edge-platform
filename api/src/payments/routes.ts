// /api/payments
//   POST /api/payments/orders   (profile)  { amountInr, idempotencyKey } -> Razorpay order for checkout
//
// REST naming: the resource is an order, so the endpoint is POST /orders
// (spec: /create-order). Response 201 for a new order, 200 when the same
// idempotency key returns an existing one.
import { Router } from "express";
import { z } from "zod";
import type { Pool } from "../db.js";
import { HttpError, requireProfile } from "../http/middleware.js";
import { InvalidAmountError, parseInrToPaise } from "../lib/money.js";
import type { PaymentGateway } from "./gateway.js";
import { createOrder } from "./service.js";

const bodySchema = z.object({
  amountInr: z.union([z.string(), z.number()]),
  idempotencyKey: z.string().uuid(),
});

export function paymentsRouter(deps: { pool: Pool; gateway: PaymentGateway; razorpayKeyId: string }): Router {
  const router = Router();

  router.post("/orders", requireProfile, async (req, res) => {
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "body must be { amountInr, idempotencyKey (uuid) }");

    let amountPaise: number;
    try {
      amountPaise = parseInrToPaise(parsed.data.amountInr);
    } catch (err) {
      if (err instanceof InvalidAmountError) throw new HttpError(400, err.message);
      throw err;
    }

    const result = await createOrder(
      { pool: deps.pool, gateway: deps.gateway },
      { userId: req.session.userId!, amountPaise, idempotencyKey: parsed.data.idempotencyKey },
    );
    const identity = req.session.identity!;
    res.status(result.created ? 201 : 200).json({
      orderId: result.orderId,
      amountPaise: result.amountPaise,
      currency: result.currency,
      keyId: deps.razorpayKeyId, // public key id, safe for the browser
      prefill: { name: identity.name, email: identity.email },
    });
  });

  return router;
}
