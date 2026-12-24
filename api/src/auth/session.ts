// Cookie sessions (express-session), stored in PostgreSQL.
//
// Why a server-side session rather than a JWT in localStorage: the cookie is
// HttpOnly, so page JavaScript (and any injected script) can't read it, and
// logging out really ends the session because the row is deleted.
import connectPgSimple from "connect-pg-simple";
import session from "express-session";
import type { Pool } from "../db.js";

export interface SessionIdentity {
  provider: "google";
  subject: string; // Google's stable "sub" claim
  email: string;
  name: string;
  avatarUrl: string | null;
}

declare module "express-session" {
  interface SessionData {
    /** Set between the redirect to Google and the callback. */
    oauthState?: string;
    codeVerifier?: string;
    /** Who Google says this is. */
    identity?: SessionIdentity;
    /** Our users.id; null until the profile is completed (onboarding). */
    userId?: string | null;
  }
}

export const SESSION_COOKIE = "garage.sid";

export function createSessionMiddleware(opts: { secret: string; secureCookie: boolean; pool?: Pool }) {
  const PgStore = connectPgSimple(session);
  return session({
    name: SESSION_COOKIE,
    secret: opts.secret,
    resave: false,
    saveUninitialized: false, // no cookie until there is something to remember
    rolling: true, // each request extends the expiry
    // Without a pool (unit tests only) express-session falls back to memory.
    store: opts.pool ? new PgStore({ pool: opts.pool, tableName: "sessions" }) : undefined,
    cookie: {
      httpOnly: true,
      // Lax: sent on top-level navigation back from Google, not on
      // cross-site POSTs, which blocks most CSRF.
      sameSite: "lax",
      secure: opts.secureCookie,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  });
}
