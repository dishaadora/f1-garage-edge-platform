// Structured JSON logs (pino): one JSON object per line, which Loki/Alloy
// already collect from the other services. Pretty-printed in development.
import { pino, type Logger } from "pino";

export type { Logger };

export function createLogger(level: string, pretty: boolean): Logger {
  return pino({
    level,
    // Never log secrets or session cookies, even at debug level.
    redact: {
      paths: ["req.headers.cookie", "req.headers.authorization", 'req.headers["x-razorpay-signature"]', 'res.headers["set-cookie"]'],
      censor: "[redacted]",
    },
    ...(pretty ? { transport: { target: "pino-pretty", options: { singleLine: true } } } : {}),
  });
}
