// SQL for the users table. Parameterised queries only ($1, $2 ...).
import type { DatabaseError } from "pg";
import type { SessionIdentity } from "../auth/session.js";
import type { Queryable } from "../db.js";
import type { ContributionStatus } from "../payments/state-machine.js";

export interface Profile {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  totalContributedPaise: number;
  createdAt: string;
}

/** One of the user's own contributions, as shown on their profile. */
export interface OwnContribution {
  id: string;
  artifactSlug: string;
  artifactName: string;
  amountPaise: number;
  currency: string;
  status: ContributionStatus;
  razorpayOrderId: string | null;
  upiVpa: string | null; // already masked when stored (ab***@okhdfc)
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Another Google account already owns this email (users.email is UNIQUE). */
export class EmailTakenError extends Error {
  constructor() {
    super("this email is already linked to another account");
  }
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  avatar_url: string | null;
  total_contributed_paise: string; // BIGINT arrives as a string from pg
  created_at: Date;
}

const USER_COLUMNS = "id, name, email, avatar_url, total_contributed_paise, created_at";

const toProfile = (r: UserRow): Profile => ({
  id: r.id,
  name: r.name,
  email: r.email,
  avatarUrl: r.avatar_url,
  // Safe as a JS number up to 2^53 paise (~9e13 rupees).
  totalContributedPaise: Number(r.total_contributed_paise),
  createdAt: r.created_at.toISOString(),
});

export async function findUserByOAuth(
  db: Queryable,
  provider: string,
  subject: string,
): Promise<Pick<Profile, "id" | "name" | "avatarUrl"> | null> {
  const { rows } = await db.query<{ id: string; name: string; avatar_url: string | null }>(
    "SELECT id, name, avatar_url FROM users WHERE oauth_provider = $1 AND oauth_subject_id = $2",
    [provider, subject],
  );
  const r = rows[0];
  return r ? { id: r.id, name: r.name, avatarUrl: r.avatar_url } : null;
}

/**
 * Create the user's row on first onboarding, or update name/avatar later.
 * One statement, keyed on the Google identity: two tabs submitting at once
 * can't create two users (a check-then-insert could).
 */
export async function upsertProfile(
  db: Queryable,
  identity: SessionIdentity,
  input: { name: string; avatarUrl: string | null },
): Promise<Profile> {
  try {
    const { rows } = await db.query<UserRow>(
      `INSERT INTO users (oauth_provider, oauth_subject_id, email, name, avatar_url)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (oauth_provider, oauth_subject_id)
       DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name,
                     avatar_url = EXCLUDED.avatar_url, updated_at = NOW()
       RETURNING ${USER_COLUMNS}`,
      [identity.provider, identity.subject, identity.email, input.name, input.avatarUrl],
    );
    return toProfile(rows[0]!);
  } catch (err) {
    if ((err as DatabaseError).code === "23505" && (err as DatabaseError).constraint === "users_email_key") {
      throw new EmailTakenError();
    }
    throw err;
  }
}

export const HISTORY_LIMIT = 50;

/** Profile plus the latest contributions, newest first. Null if the user is gone. */
export async function getProfileWithHistory(
  db: Queryable,
  userId: string,
): Promise<{ profile: Profile; contributions: OwnContribution[] } | null> {
  const users = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [userId]);
  const user = users.rows[0];
  if (!user) return null;

  const { rows } = await db.query<{
    id: string;
    artifact_slug: string;
    artifact_name: string;
    amount_paise: string;
    currency: string;
    status: ContributionStatus;
    razorpay_order_id: string | null;
    upi_vpa: string | null;
    failure_reason: string | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT c.id, a.slug AS artifact_slug, a.name AS artifact_name, c.amount_paise,
            c.currency, c.status, c.razorpay_order_id, c.upi_vpa, c.failure_reason,
            c.created_at, c.updated_at
       FROM contributions c
       JOIN artifacts a ON a.id = c.artifact_id
      WHERE c.user_id = $1
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $2`,
    [userId, HISTORY_LIMIT],
  );

  return {
    profile: toProfile(user),
    contributions: rows.map((r) => ({
      id: r.id,
      artifactSlug: r.artifact_slug,
      artifactName: r.artifact_name,
      amountPaise: Number(r.amount_paise),
      currency: r.currency,
      status: r.status,
      razorpayOrderId: r.razorpay_order_id,
      upiVpa: r.upi_vpa,
      failureReason: r.failure_reason,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    })),
  };
}
