// /api/artifacts  (public)
//   GET /api/artifacts         -> the three artifacts, in ring order, with funding totals
//   GET /api/artifacts/:slug   -> one artifact (its page)
import { Router } from "express";
import type { Queryable } from "../db.js";
import { HttpError } from "../http/middleware.js";
import { getArtifactBySlug, listArtifacts } from "./repository.js";

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function artifactsRouter(deps: { db: Queryable }): Router {
  const router = Router();

  router.get("/", async (_req, res) => {
    res.json({ items: await listArtifacts(deps.db) });
  });

  router.get("/:slug", async (req, res) => {
    const { slug } = req.params;
    // Checked before querying: anything that can't be a slug is a plain 404.
    if (slug.length > 60 || !SLUG_RE.test(slug)) throw new HttpError(404, "artifact not found");
    const artifact = await getArtifactBySlug(deps.db, slug);
    if (!artifact) throw new HttpError(404, "artifact not found");
    res.json(artifact);
  });

  return router;
}
