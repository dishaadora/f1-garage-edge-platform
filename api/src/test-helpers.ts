// Test wiring: the real app with fakes for the database, Google and Razorpay.
// Not imported by production code (excluded from the build with the tests).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Google } from "arctic";
import express from "express";
import { createApp } from "./app.js";
import { createSessionMiddleware, type SessionIdentity } from "./auth/session.js";
import type { Pool } from "./db.js";
import { createLogger } from "./logger.js";
import type { ContributionUpdate } from "./payments/events.js";
import type { PaymentGateway } from "./payments/gateway.js";
import { verifyHmacSha256Hex } from "./payments/signature.js";
import { createRealtime, type Realtime } from "./realtime/socket.js";

export const WEBHOOK_SECRET = "whsec_test";
export const WEB_ORIGIN = "http://localhost:3000";

/** A pool whose every query fails, like a database that is down. */
export const deadPool = {
  query: async () => {
    throw new Error("connect ECONNREFUSED (fake)");
  },
} as unknown as Pool;

export const fakeGateway: PaymentGateway = {
  name: "fake",
  createOrder: async () => {
    throw new Error("fake gateway: createOrder not expected in this test");
  },
  verifyWebhookSignature: (raw, sig) => verifyHmacSha256Hex(raw, sig, WEBHOOK_SECRET),
  fetchOrderPayments: async () => [],
};

export interface TestServer {
  url: string;
  server: Server;
  realtime: Realtime;
  sent: Array<{ userId: string; update: ContributionUpdate }>;
  close(): Promise<void>;
}

/**
 * Starts the full app + socket.io on a random port, with a database that is
 * down unless a real pool is passed (see db.test.ts). Adds one test-only route,
 * POST /test/login, that puts an identity in the session (standing in for the
 * Google round trip, which can't run in a unit test).
 */
export async function startTestServer(opts: { pool?: Pool; gateway?: PaymentGateway } = {}): Promise<TestServer> {
  const logger = createLogger("silent", false);
  const sessionMiddleware = createSessionMiddleware({ secret: "x".repeat(32), secureCookie: false }); // memory store
  // Same wiring order as server.ts: handler first, then socket.io.
  let handler: express.Express | undefined;
  const server = createServer((req, res) => handler!(req, res));
  const realtime = createRealtime(server, { webOrigin: WEB_ORIGIN, sessionMiddleware, logger });
  const sent: TestServer["sent"] = [];

  const app = createApp({
    pool: opts.pool ?? deadPool,
    gateway: opts.gateway ?? fakeGateway,
    google: new Google("id", "secret", "http://localhost:4000/api/auth/google/callback"),
    sessionMiddleware,
    notifier: {
      contributionUpdated(userId, update) {
        sent.push({ userId, update });
        realtime.contributionUpdated(userId, update);
      },
    },
    realtime,
    logger,
    webOrigin: WEB_ORIGIN,
    razorpayKeyId: "rzp_test_fake",
    trustProxy: false,
  });

  const outer = express();
  outer.post("/test/login", sessionMiddleware, express.json(), (req, res) => {
    const body = req.body as { userId?: string | null; identity?: Partial<SessionIdentity> };
    req.session.identity = {
      provider: "google",
      subject: "google-sub-1",
      email: "fan@example.com",
      name: "Test Fan",
      avatarUrl: null,
      ...body.identity,
    };
    req.session.userId = body.userId ?? null;
    req.session.save(() => res.status(204).end());
  });
  outer.use(app);
  handler = outer;

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, server, realtime, sent, close: () => realtime.close() };
}

/** Logs in through /test/login and returns the session cookie. */
export async function login(
  url: string,
  userId: string | null,
  identity: Partial<SessionIdentity> = {},
): Promise<string> {
  const res = await fetch(`${url}/test/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId, identity }),
  });
  const cookie = res.headers.get("set-cookie");
  if (!cookie) throw new Error("no session cookie set");
  return cookie.split(";")[0]!;
}
