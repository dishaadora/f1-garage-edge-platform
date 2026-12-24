// /api/users
//   POST /api/users/profile   (signed in)   { name, avatarUrl? } -> create/update our users row
//   GET  /api/users/me        (profile)     profile + total + last 50 contributions
import { Router, type Request } from "express";
import { z } from "zod";
import type { Queryable } from "../db.js";
import { HttpError, requireProfile, requireSession } from "../http/middleware.js";
import type { Realtime } from "../realtime/socket.js";
import { EmailTakenError, getProfileWithHistory, upsertProfile } from "./repository.js";

export const profileBodySchema = z.object({
  // Trim, then reject anything that looks like markup: we never need < or >
  // in a display name, and refusing them is simpler than sanitising.
  name: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .refine((s) => !/[<>]/.test(s), "name must not contain < or >"),
  avatarUrl: z.string().url().startsWith("https://").max(2048).optional(),
});

const saveSession = (req: Request) => new Promise<void>((ok, fail) => req.session.save((e) => (e ? fail(e) : ok())));

export function usersRouter(deps: { db: Queryable; realtime?: Pick<Realtime, "linkSessionToUser"> }): Router {
  const router = Router();

  router.post("/profile", requireSession, async (req, res) => {
    const parsed = profileBodySchema.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "invalid body");
    const identity = req.session.identity!;

    let profile;
    try {
      profile = await upsertProfile(deps.db, identity, {
        name: parsed.data.name,
        // No avatar sent: keep the Google profile picture.
        avatarUrl: parsed.data.avatarUrl ?? identity.avatarUrl,
      });
    } catch (err) {
      if (err instanceof EmailTakenError) throw new HttpError(409, err.message);
      throw err;
    }

    // Save the session before linking the socket, so a socket that reconnects
    // right after this already finds userId in the stored session.
    req.session.userId = profile.id;
    req.session.identity = { ...identity, name: profile.name, avatarUrl: profile.avatarUrl };
    await saveSession(req);
    deps.realtime?.linkSessionToUser(req.session.id, profile.id); // live updates start now

    res.json(profile);
  });

  router.get("/me", requireProfile, async (req, res) => {
    // The frontend also calls this after a socket reconnect, to catch up on
    // any event it missed while disconnected.
    const me = await getProfileWithHistory(deps.db, req.session.userId!);
    if (!me) throw new HttpError(404, "profile not found; sign in again");
    res.json(me);
  });

  return router;
}
