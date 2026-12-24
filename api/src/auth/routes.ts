// Google sign-in (OAuth 2.0 authorization code flow with PKCE), using arctic.
//
//   GET  /api/auth/google            -> redirect to Google's consent screen
//   GET  /api/auth/google/callback   -> Google redirects back here with ?code&state
//   GET  /api/auth/session           -> who am I? (used by the frontend)
//   POST /api/auth/logout
//
// `state` stops another site from completing a login into our session (login
// CSRF); the PKCE code verifier means a stolen ?code is useless on its own.
import { Router, type Request } from "express";
import { decodeIdToken, generateCodeVerifier, generateState, type Google } from "arctic";
import type { Queryable } from "../db.js";
import type { Logger } from "../logger.js";
import type { Realtime } from "../realtime/socket.js";
import { findUserByOAuth } from "../users/repository.js";
import { SESSION_COOKIE } from "./session.js";

interface GoogleIdClaims {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  picture?: string;
}

// express-session's regenerate/save/destroy are callback-based.
const regenerate = (req: Request) => new Promise<void>((ok, fail) => req.session.regenerate((e) => (e ? fail(e) : ok())));
const save = (req: Request) => new Promise<void>((ok, fail) => req.session.save((e) => (e ? fail(e) : ok())));
const destroy = (req: Request) => new Promise<void>((ok, fail) => req.session.destroy((e) => (e ? fail(e) : ok())));

export function authRouter(deps: {
  google: Google;
  db: Queryable;
  webOrigin: string;
  realtime?: Pick<Realtime, "disconnectSession">;
  logger: Logger;
}): Router {
  const router = Router();

  router.get("/google", async (req, res) => {
    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    req.session.oauthState = state;
    req.session.codeVerifier = codeVerifier;
    await save(req);
    res.redirect(deps.google.createAuthorizationURL(state, codeVerifier, ["openid", "profile", "email"]).toString());
  });

  router.get("/google/callback", async (req, res) => {
    const fail = (reason: string) => {
      deps.logger.warn({ reason }, "google sign-in failed");
      res.redirect(`${deps.webOrigin}/?authError=1`);
    };

    const { code, state } = req.query;
    const expectedState = req.session.oauthState;
    const codeVerifier = req.session.codeVerifier;
    if (typeof code !== "string" || typeof state !== "string" || !expectedState || !codeVerifier) {
      return fail("missing code, state or verifier");
    }
    if (state !== expectedState) return fail("state mismatch");

    let claims: GoogleIdClaims;
    try {
      const tokens = await deps.google.validateAuthorizationCode(code, codeVerifier);
      // We got this ID token straight from Google's token endpoint over TLS,
      // so OpenID Connect allows using it without re-checking its signature.
      claims = decodeIdToken(tokens.idToken()) as GoogleIdClaims;
    } catch (err) {
      deps.logger.warn({ err }, "code exchange with Google failed");
      return fail("code exchange failed");
    }
    if (!claims.email_verified) return fail("email not verified");

    // Returning users keep the display name and avatar they chose at onboarding.
    const user = await findUserByOAuth(deps.db, "google", claims.sub);

    // New session id after login, so a session id planted before login
    // (session fixation) is worthless.
    await regenerate(req);
    req.session.identity = {
      provider: "google",
      subject: claims.sub,
      email: claims.email,
      name: user?.name ?? claims.name ?? claims.email,
      avatarUrl: user ? user.avatarUrl : (claims.picture ?? null),
    };
    req.session.userId = user?.id ?? null;
    await save(req);

    res.redirect(user ? `${deps.webOrigin}/` : `${deps.webOrigin}/?onboarding=1`);
  });

  router.get("/session", (req, res) => {
    const identity = req.session.identity;
    if (!identity) return res.json({ signedIn: false });
    res.json({
      signedIn: true,
      needsOnboarding: !req.session.userId,
      user: { id: req.session.userId ?? null, name: identity.name, email: identity.email, avatarUrl: identity.avatarUrl },
    });
  });

  router.post("/logout", async (req, res) => {
    const sid = req.session.id;
    await destroy(req);
    deps.realtime?.disconnectSession(sid);
    res.clearCookie(SESSION_COOKIE).status(204).end();
  });

  return router;
}
