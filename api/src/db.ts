// PostgreSQL access: one pool per process, plus BEGIN ... COMMIT helper.
// All queries use $1, $2 placeholders; never build SQL with string concatenation.
import pg from "pg";

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

/** The part of a pool the routes use; lets tests pass a fake. */
export type Queryable = Pick<pg.Pool, "query">;

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
