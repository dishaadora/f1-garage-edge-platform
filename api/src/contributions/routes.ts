// /api/contributions
//   GET /api/contributions/feed?limit=20&before=<cursor>   (public)
//   SUCCEEDED contributions, newest first: name, avatar, amount, time only.
import { Router } from "express";
import { z } from "zod";
import type { Queryable } from "../db.js";
import { HttpError } from "../http/middleware.js";
import { decodeCursor, FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT, InvalidCursorError, listFeed } from "./repository.js";

const feedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(FEED_MAX_LIMIT).default(FEED_DEFAULT_LIMIT),
  before: z.string().max(200).optional(),
});

export function contributionsRouter(deps: { db: Queryable }): Router {
  const router = Router();

  router.get("/feed", async (req, res) => {
    const parsed = feedQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, `invalid query: ${parsed.error.issues[0]?.path.join(".")}`);
    try {
      const before = parsed.data.before ? decodeCursor(parsed.data.before) : undefined;
      res.json(await listFeed(deps.db, { limit: parsed.data.limit, before }));
    } catch (err) {
      if (err instanceof InvalidCursorError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  return router;
}
