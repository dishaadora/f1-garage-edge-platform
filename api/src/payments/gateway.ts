// The payment gateway, seen through an interface.
//
// The rest of the app (service, routes) talks only to PaymentGateway, never to
// the Razorpay SDK directly. That keeps Razorpay-specific details in one file,
// lets unit tests use a fake gateway with no network, and means swapping or
// adding a provider later touches one adapter, not the business logic.

export interface CreateOrderInput {
  amountPaise: number;
  /** Our idempotency key; Razorpay stores it as the order's receipt (max 40 chars). */
  receipt: string;
  notes: Record<string, string>;
}

export interface GatewayOrder {
  id: string;
  amountPaise: number;
  currency: "INR";
}

export type GatewayPaymentStatus = "created" | "authorized" | "captured" | "refunded" | "failed";

export interface GatewayPayment {
  id: string;
  orderId: string;
  status: GatewayPaymentStatus;
  amountPaise: number;
  currency: string;
  method: string;
  vpa: string | null;
  errorDescription: string | null;
}

export interface PaymentGateway {
  readonly name: string;
  createOrder(input: CreateOrderInput): Promise<GatewayOrder>;
  /** Checks the webhook signature over the exact bytes received. */
  verifyWebhookSignature(rawBody: Buffer, signature: string | null): boolean;
  /** Used by reconciliation to ask the gateway what really happened to an order. */
  fetchOrderPayments(orderId: string): Promise<GatewayPayment[]>;
}
