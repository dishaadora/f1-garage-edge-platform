// Minimal SQL migration runner (no ORM, per the spec). Used by
// scripts/migrate.ts (npm run migrate) and by the database tests.
//
// Applies every migrations/NNN_name.sql file not yet recorded in the
// schema_migrations table, in name order, each inside its own transaction:
// a migration either applies completely or not at all. An advisory lock stops
// two runners (e.g. two pods starting at once) from applying the same file.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const LOCK_ID = 727_001; // arbitrary, just unique to this app

export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "..", "migrations");

export async function runMigrations(
  connectionString: string,
  opts: { dir?: string; log?: (line: string) => void } = {},
): Promise<string[]> {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  const log = opts.log ?? (() => {});
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    const { rows } = await client.query<{ version: string }>("SELECT version FROM schema_migrations");
    const applied = new Set(rows.map((r) => r.version));
    const files = (await readdir(dir)).filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f)).sort();

    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(path.join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        log(`applied  ${file}`);
        newlyApplied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${file} failed and was rolled back: ${(err as Error).message}`);
      }
    }
    return newlyApplied;
  } finally {
    await client.end(); // also releases the advisory lock
  }
}
