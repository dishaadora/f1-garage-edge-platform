// Razorpay adapter: the only file that imports the Razorpay SDK.
import Razorpay from "razorpay";
import type { CreateOrderInput, GatewayOrder, GatewayPayment, PaymentGateway } from "./gateway.js";
import { verifyHmacSha256Hex } from "./signature.js";

export class RazorpayGateway implements PaymentGateway {
  readonly name = "razorpay";
  private readonly client: Razorpay;

  constructor(opts: { keyId: string; keySecret: string; webhookSecret: string }) {
    this.client = new Razorpay({ key_id: opts.keyId, key_secret: opts.keySecret });
    this.webhookSecret = opts.webhookSecret;
  }

  private readonly webhookSecret: string;

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    // Restricting checkout to UPI happens in the browser (checkout `config`
    // block); the order itself is method-agnostic. The webhook handler
    // double-checks that the captured payment really was UPI.
    const order = await this.client.orders.create({
      amount: input.amountPaise,
      currency: "INR",
      receipt: input.receipt,
      notes: input.notes,
    });
    return { id: order.id, amountPaise: Number(order.amount), currency: "INR" };
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | null): boolean {
    return verifyHmacSha256Hex(rawBody, signature, this.webhookSecret);
  }

  async fetchOrderPayments(orderId: string): Promise<GatewayPayment[]> {
    const res = await this.client.orders.fetchPayments(orderId);
    return res.items.map((p) => ({
      id: p.id,
      orderId: p.order_id,
      status: p.status,
      amountPaise: Number(p.amount),
      currency: p.currency,
      method: p.method,
      vpa: p.vpa ?? null,
      errorDescription: p.error_description ?? null,
    }));
  }
}
