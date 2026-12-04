import pg from 'pg';

export function createDatabasePool(connectionString = process.env.DATABASE_URL) {
  return new pg.Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
    statement_timeout: 2_000,
    idleTimeoutMillis: 30_000,
  });
}

/** Explicit migration CLI only. Schema backfills can exceed the request pool's
 * two-second budget; keep that separate and still bound lock waits and work. */
export function createMigrationPool(connectionString = process.env.DATABASE_URL) {
  return new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10_000,
    lock_timeout: 10_000,
    statement_timeout: 120_000,
    query_timeout: 125_000,
    idleTimeoutMillis: 30_000,
  });
}
