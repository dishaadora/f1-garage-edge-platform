// Public contributors feed: SUCCEEDED contributions, newest first.
//
// Privacy: the SELECT names only display name, avatar, amount and time. Email,
// UPI ID and internal ids are never read, so they can't leak by accident.
//
// Paging is by cursor ("the 20 before this point"), not page numbers: new
// contributions arriving at the top would shift numbered pages and show
// duplicates. The cursor is the last row's (created_at, id); id breaks ties
// between rows with the same timestamp. created_at travels as Postgres's own
// text form, because a JS Date keeps milliseconds and would drop the
// microseconds Postgres stores, skipping or repeating rows.
import type { Queryable } from "../db.js";

export interface FeedItem {
  name: string;
  artifactSlug: string;
  artifactName: string;
  avatarUrl: string | null;
  amountPaise: number;
  createdAt: string;
}

export interface FeedPage {
  items: FeedItem[];
  /** Pass back as ?before= for the next (older) page; null on the last page. */
  nextCursor: string | null;
}

export const FEED_DEFAULT_LIMIT = 20;
export const FEED_MAX_LIMIT = 50;

export class InvalidCursorError extends Error {
  constructor() {
    super("invalid cursor");
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString("base64url");
}

export function decodeCursor(cursor: string): { createdAt: string; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2) {
      const [createdAt, id] = value as unknown[];
      if (typeof createdAt === "string" && createdAt.length <= 40 && typeof id === "string" && UUID_RE.test(id)) {
        return { createdAt, id };
      }
    }
  } catch {
    // fall through
  }
  throw new InvalidCursorError();
}

export async function listFeed(
  db: Queryable,
  opts: { limit: number; before?: { createdAt: string; id: string } },
): Promise<FeedPage> {
  const params: unknown[] = [opts.limit + 1]; // one extra row tells us if there is a next page
  let where = "c.status = 'SUCCEEDED'";
  if (opts.before) {
    params.push(opts.before.createdAt, opts.before.id);
    where += " AND (c.created_at, c.id) < ($2::timestamptz, $3::uuid)";
  }

  let rows;
  try {
    ({ rows } = await db.query<{
      id: string;
      cursor_ts: string;
      name: string;
      avatar_url: string | null;
      artifact_slug: string;
      artifact_name: string;
      amount_paise: string;
      created_at: Date;
    }>(
      `SELECT c.id, c.created_at::text AS cursor_ts, c.created_at, c.amount_paise,
              u.name, u.avatar_url, a.slug AS artifact_slug, a.name AS artifact_name
         FROM contributions c
         JOIN users u ON u.id = c.user_id
         JOIN artifacts a ON a.id = c.artifact_id
        WHERE ${where}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $1`,
      params,
    ));
  } catch (err) {
    // 22007/22008: the cursor's timestamp text isn't a valid timestamptz
    const code = (err as { code?: string }).code;
    if (opts.before && (code === "22007" || code === "22008")) throw new InvalidCursorError();
    throw err;
  }

  const page = rows.slice(0, opts.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      name: r.name,
      avatarUrl: r.avatar_url,
      artifactSlug: r.artifact_slug,
      artifactName: r.artifact_name,
      amountPaise: Number(r.amount_paise),
      createdAt: r.created_at.toISOString(),
    })),
    nextCursor: rows.length > opts.limit && last ? encodeCursor(last.cursor_ts, last.id) : null,
  };
}
