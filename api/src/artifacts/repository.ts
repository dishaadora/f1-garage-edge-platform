// SQL for the artifacts people fund. Totals are stored on the row and only go
// up (no refunds); see migrations/004_artifacts.sql.
import type { Queryable } from "../db.js";

export interface Artifact {
  slug: string;
  name: string;
  description: string;
  imagePath: string;
  imageAlt: string;
  tags: string[];
  fundingRaisedPaise: number;
  highestContributionPaise: number; // amount only: who gave it is never exposed
}

interface ArtifactRow {
  slug: string;
  name: string;
  description: string;
  image_path: string;
  image_alt: string;
  tags: string[];
  funding_raised_paise: string; // BIGINT arrives as a string from pg
  highest_contribution_paise: string;
}

const COLUMNS = `slug, name, description, image_path, image_alt, tags,
                 funding_raised_paise, highest_contribution_paise`;

const toArtifact = (r: ArtifactRow): Artifact => ({
  slug: r.slug,
  name: r.name,
  description: r.description,
  imagePath: r.image_path,
  imageAlt: r.image_alt,
  tags: r.tags,
  fundingRaisedPaise: Number(r.funding_raised_paise),
  highestContributionPaise: Number(r.highest_contribution_paise),
});

/** All artifacts in ring order (display_order). */
export async function listArtifacts(db: Queryable): Promise<Artifact[]> {
  const { rows } = await db.query<ArtifactRow>(`SELECT ${COLUMNS} FROM artifacts ORDER BY display_order`);
  return rows.map(toArtifact);
}

export async function getArtifactBySlug(db: Queryable, slug: string): Promise<Artifact | null> {
  const { rows } = await db.query<ArtifactRow>(`SELECT ${COLUMNS} FROM artifacts WHERE slug = $1`, [slug]);
  return rows[0] ? toArtifact(rows[0]) : null;
}

/** For step 4: order creation needs the artifact's id to store on the contribution. */
export async function getArtifactIdBySlug(db: Queryable, slug: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM artifacts WHERE slug = $1", [slug]);
  return rows[0]?.id ?? null;
}

/**
 * Add one successful payment to an artifact's stored totals. Called by the
 * step-4 webhook handler inside the transaction that marks the contribution
 * SUCCEEDED, so the totals and the status change commit together or not at all.
 *
 * One UPDATE, computed by Postgres from the current row: two payments landing
 * at the same moment can't both read the old total and overwrite each other
 * (the "lost update" a read-then-write in JavaScript would allow).
 */
export async function recordArtifactFunding(db: Queryable, artifactId: string, amountPaise: number): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE artifacts
        SET funding_raised_paise       = funding_raised_paise + $2,
            highest_contribution_paise = GREATEST(highest_contribution_paise, $2),
            updated_at                 = NOW()
      WHERE id = $1`,
    [artifactId, amountPaise],
  );
  if (rowCount !== 1) throw new Error(`artifact ${artifactId} not found`);
}
