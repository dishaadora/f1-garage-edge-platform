// npm run migrate: applies pending migrations to DATABASE_URL (from .env).
// The runner itself lives in src/migrations.ts so the tests can reuse it.
import { runMigrations } from "../src/migrations.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set (copy .env.example to .env)");
  process.exit(1);
}

try {
  const applied = await runMigrations(connectionString, { log: console.log });
  console.log(applied.length === 0 ? "database is up to date" : `${applied.length} migration(s) applied`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
