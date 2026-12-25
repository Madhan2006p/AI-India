import { createHash } from 'node:crypto';
import { attachDatabasePool } from '@vercel/functions';
import pg from 'pg';
import { config } from './config.ts';
import { schema } from './schema.ts';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.databasePoolSize,
  connectionTimeoutMillis: 10_000, // fail and say so, rather than wait forever
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
});
// An idle connection dropping must not crash the process; the pool replaces it.
pool.on('error', (err) => console.error('postgres pool error', err.message));

if (config.serverless) attachDatabasePool(pool); // closes idle connections before the instance is frozen

/** Anything that can run a query: the pool, or the client of an open transaction. */
export type Db = Pick<pg.PoolClient, 'query'>;

export async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function migrate(): Promise<void> {
  const version = createHash('sha256').update(schema).digest('hex');
  const applied = async (db: Db) => {
    const { rows: [table] } = await db.query(`SELECT to_regclass('schema_version') AS name`);
    return table.name !== null && (await db.query('SELECT 1 FROM schema_version WHERE version = $1', [version])).rowCount === 1;
  };
  // Usual case. Re-running the DDL would briefly lock busy tables at every serverless cold start.
  if (await applied(pool)) return;
  await tx(async (db) => {
    await db.query(`SET LOCAL lock_timeout = '15s'`);
    await db.query('SELECT pg_advisory_xact_lock(727001)'); // several instances booting at once
    if (await applied(db)) return;
    await db.query(schema);
    await db.query('INSERT INTO schema_version (version) VALUES ($1)', [version]);
  });
}
