import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Optional: .env.test sets TEST_DATABASE_URL, which turns on src/db.test.ts.
if (existsSync(".env.test")) process.loadEnvFile(".env.test");

export default defineConfig({
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
