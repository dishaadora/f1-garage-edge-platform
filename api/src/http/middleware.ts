// Shared REST plumbing: JSON errors, auth guards, and CSRF/content-type checks.
import type { ErrorRequestHandler, RequestHandler } from "express";
import type { Logger } from "../logger.js";
import { NotImplementedError } from "../payments/service.js";

/** Throw from a handler to send `{ error }` with a specific status. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Signed in with Google (profile may still be incomplete). */
export const requireSession: RequestHandler = (req, _res, next) => {
  if (!req.session.identity) return next(new HttpError(401, "sign in first"));
  next();
};

/** Signed in AND has completed the profile (has a users row). */
export const requireProfile: RequestHandler = (req, _res, next) => {
  if (!req.session.identity) return next(new HttpError(401, "sign in first"));
  if (!req.session.userId) return next(new HttpError(403, "complete your profile first"));
  next();
};

/**
 * State-changing requests must be JSON. An HTML form on another site can POST
 * text/plain or form data without a CORS preflight, but not application/json,
 * so this closes the remaining CSRF gap that SameSite=Lax leaves for
 * same-site origins. (The Razorpay webhook is mounted before this.)
 */
export const requireJsonBody: RequestHandler = (req, _res, next) => {
  const mutating = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE";
  if (mutating && req.headers["content-length"] !== "0" && !req.is("application/json")) {
    return next(new HttpError(415, "send JSON (Content-Type: application/json)"));
  }
  next();
};

export const notFound: RequestHandler = (_req, _res, next) => next(new HttpError(404, "not found"));

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err instanceof NotImplementedError) return res.status(501).json({ error: err.message });
    // body-parser errors (malformed JSON, too large) carry a status
    const status = typeof err?.status === "number" && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logger.error({ err, path: req.path }, "unhandled error");
    res.status(status).json({ error: status === 500 ? "internal error" : String(err.message ?? "bad request") });
  };
}
