// Builds the Express app from its dependencies. No listening, no globals:
// server.ts wires real dependencies, tests wire fakes (see app.test.ts).
import cors from "cors";
import express, { type RequestHandler } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import type { Google } from "arctic";
import { artifactsRouter } from "./artifacts/routes.js";
import { authRouter } from "./auth/routes.js";
import { contributionsRouter } from "./contributions/routes.js";
import type { Pool, Queryable } from "./db.js";
import { errorHandler, notFound, requireJsonBody } from "./http/middleware.js";
import type { Logger } from "./logger.js";
import type { ContributionNotifier } from "./payments/events.js";
import type { PaymentGateway } from "./payments/gateway.js";
import { paymentsRouter } from "./payments/routes.js";
import type { Realtime } from "./realtime/socket.js";
import { usersRouter } from "./users/routes.js";
import { razorpayWebhookRouter } from "./webhooks/razorpay.js";

export interface AppDeps {
  pool: Pool;
  gateway: PaymentGateway;
  google: Google;
  sessionMiddleware: RequestHandler;
  notifier: ContributionNotifier;
  realtime?: Pick<Realtime, "linkSessionToUser" | "disconnectSession">;
  logger: Logger;
  webOrigin: string;
  razorpayKeyId: string;
  trustProxy: boolean;
}

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // Behind a load balancer / ingress, trust X-Forwarded-Proto so secure
  // cookies work. Only enable when there really is a proxy in front.
  if (deps.trustProxy) app.set("trust proxy", 1);

  app.use(pinoHttp({ logger: deps.logger, autoLogging: { ignore: (req) => req.url === "/api/health" } }));
  app.use(helmet());

  // Health first: no session, no CORS. Used by Docker / Kubernetes probes.
  const db: Queryable = deps.pool;
  app.get("/api/health", async (_req, res) => {
    try {
      const { rows } = await db.query<{ applied: string }>("SELECT count(*)::text AS applied FROM schema_migrations");
      res.json({ status: "ok", database: "reachable", migrationsApplied: Number(rows[0]?.applied ?? 0) });
    } catch (err) {
      res.status(503).json({ status: "error", database: (err as Error).message });
    }
  });

  // Webhook before CORS, sessions and the JSON parser: server-to-server,
  // raw body, authenticated by its HMAC signature alone.
  app.use("/api/webhooks/razorpay", razorpayWebhookRouter({ pool: deps.pool, gateway: deps.gateway, notifier: deps.notifier, logger: deps.logger }));

  // Browser-facing API: credentialed CORS for the frontend origin only.
  app.use(cors({ origin: deps.webOrigin, credentials: true }));
  app.use(deps.sessionMiddleware);
  app.use(requireJsonBody);
  app.use(express.json({ limit: "16kb" }));

  app.use("/api/auth", authRouter({ google: deps.google, db, webOrigin: deps.webOrigin, realtime: deps.realtime, logger: deps.logger }));
  app.use("/api/users", usersRouter({ db, realtime: deps.realtime }));
  app.use("/api/artifacts", artifactsRouter({ db }));
  app.use("/api/contributions", contributionsRouter({ db }));
  app.use("/api/payments", paymentsRouter({ pool: deps.pool, gateway: deps.gateway, razorpayKeyId: deps.razorpayKeyId }));

  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
