// Sends a correctly signed, Razorpay-shaped webhook to the LOCAL API, so you
// can watch a contribution go PENDING -> SUCCEEDED (and the socket.io push)
// without a public tunnel. It signs with RAZORPAY_WEBHOOK_SECRET from .env,
// exactly as Razorpay would, so it goes through the real signature check.
//
//   npm run webhook:test                          latest PENDING order -> payment.captured
//   npm run webhook:test -- --event payment.failed
//   npm run webhook:test -- --order order_Abc123 --amount 100   (mismatch test)
//
// Development only: refuses to run when NODE_ENV=production. It looks up the
// order's amount in the database so the webhook matches the order, unless
// you pass --amount to test the mismatch path.
import { createHmac, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import pg from "pg";

const { values } = parseArgs({
  options: {
    order: { type: "string" },
    event: { type: "string", default: "payment.captured" },
    amount: { type: "string" }, // paise
    vpa: { type: "string", default: "success@razorpay" },
    "event-id": { type: "string" },
  },
});

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (run through npm so .env is loaded)`);
  return v;
};
if (process.env.NODE_ENV === "production") throw new Error("refusing to send fake webhooks in production");
if (!["payment.captured", "payment.failed", "order.paid"].includes(values.event!)) {
  throw new Error("--event must be payment.captured, payment.failed or order.paid");
}

const client = new pg.Client({ connectionString: env("DATABASE_URL") });
await client.connect();
const { rows } = await client.query<{ razorpay_order_id: string; amount_paise: string; status: string }>(
  values.order
    ? "SELECT razorpay_order_id, amount_paise, status FROM contributions WHERE razorpay_order_id = $1"
    : `SELECT razorpay_order_id, amount_paise, status FROM contributions
        WHERE status IN ('PENDING', 'FAILED') AND razorpay_order_id IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
  values.order ? [values.order] : [],
);
await client.end();
const row = rows[0];
if (!row) throw new Error(values.order ? `no contribution with order ${values.order}` : "no PENDING/FAILED contribution with an order; create one first");

const failed = values.event === "payment.failed";
const body = JSON.stringify({
  entity: "event",
  event: values.event,
  payload: {
    payment: {
      entity: {
        id: `pay_test${randomUUID().replaceAll("-", "").slice(0, 10)}`,
        order_id: row.razorpay_order_id,
        amount: values.amount ? Number(values.amount) : Number(row.amount_paise),
        currency: "INR",
        status: failed ? "failed" : "captured",
        method: "upi",
        vpa: values.vpa,
        error_description: failed ? "Payment was declined (simulated)" : null,
      },
    },
  },
  created_at: Math.floor(Date.now() / 1000),
});

const url = `${env("API_ORIGIN")}/api/webhooks/razorpay`;
const eventId = values["event-id"] ?? `evt_test_${randomUUID()}`;
const res = await fetch(url, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-razorpay-event-id": eventId,
    "x-razorpay-signature": createHmac("sha256", env("RAZORPAY_WEBHOOK_SECRET")).update(body).digest("hex"),
  },
  body,
});
console.log(`${values.event} for ${row.razorpay_order_id} (was ${row.status}), event id ${eventId}`);
console.log(`-> ${res.status} ${await res.text()}`);
