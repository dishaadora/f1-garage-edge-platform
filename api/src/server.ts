// Entry point: build real dependencies, start HTTP + socket.io on one port,
// and shut down cleanly on SIGTERM (Kubernetes) or Ctrl+C.
import { createServer } from "node:http";
import { Google } from "arctic";
import { createApp } from "./app.js";
import { createSessionMiddleware } from "./auth/session.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db.js";
import { createLogger } from "./logger.js";
import { RazorpayGateway } from "./payments/razorpay-gateway.js";
import { reconcilePendingContributions } from "./payments/reconcile.js";
import { createRealtime } from "./realtime/socket.js";

const config = loadConfig();
const logger = createLogger(config.LOG_LEVEL, config.NODE_ENV === "development");
const isProduction = config.NODE_ENV === "production";

const pool = createPool(config.DATABASE_URL);
const sessionMiddleware = createSessionMiddleware({ secret: config.SESSION_SECRET, secureCookie: isProduction, pool });
const gateway = new RazorpayGateway({
  keyId: config.RAZORPAY_KEY_ID,
  keySecret: config.RAZORPAY_KEY_SECRET,
  webhookSecret: config.RAZORPAY_WEBHOOK_SECRET,
});
const google = new Google(config.GOOGLE_CLIENT_ID, config.GOOGLE_CLIENT_SECRET, `${config.API_ORIGIN}/api/auth/google/callback`);

// One HTTP server shared by Express (REST) and socket.io.
// Order matters: the request handler must exist BEFORE socket.io attaches,
// because socket.io wraps the existing handler so it can claim /socket.io/
// requests first (the HTTP long-polling transport browsers start with).
// Attaching Express afterwards made Express answer those with 404.
// The app needs `realtime`, so the handler delegates to it once built.
let app: ReturnType<typeof createApp> | undefined;
const httpServer = createServer((req, res) => app!(req, res));
const realtime = createRealtime(httpServer, { webOrigin: config.WEB_ORIGIN, sessionMiddleware, logger });
app = createApp({
  pool,
  gateway,
  google,
  sessionMiddleware,
  notifier: realtime,
  realtime,
  logger,
  webOrigin: config.WEB_ORIGIN,
  razorpayKeyId: config.RAZORPAY_KEY_ID,
  trustProxy: isProduction,
});

httpServer.listen(config.PORT, () => {
  logger.info({ port: config.PORT, webOrigin: config.WEB_ORIGIN }, "garage-api listening (REST + socket.io)");
});

// Reconciliation runs inside the API process (not a separate cron job) so
// that a contribution it fixes is pushed over socket.io like a webhook would.
// A run is skipped while the previous one is still going.
let reconcileRunning = false;
const reconcileTimer =
  config.RECONCILE_INTERVAL_MINUTES > 0
    ? setInterval(() => {
        if (reconcileRunning) return;
        reconcileRunning = true;
        reconcilePendingContributions({ pool, gateway, notifier: realtime, logger })
          .catch((err: unknown) => logger.error({ err }, "reconciliation run failed"))
          .finally(() => {
            reconcileRunning = false;
          });
      }, config.RECONCILE_INTERVAL_MINUTES * 60_000)
    : undefined;

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down");
  // Force exit if something hangs, well inside Kubernetes' 30 s grace period.
  setTimeout(() => process.exit(1), 10_000).unref();
  clearInterval(reconcileTimer);
  await realtime.close(); // closes sockets and the HTTP server; in-flight requests finish
  await pool.end();
  logger.info("shutdown complete");
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
