import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { createMigrationPool } from './pool.js';

export interface Migration { version: number; name: string; sql: string }

export async function loadMigrations(directory = new URL('./migrations/', import.meta.url)): Promise<Migration[]> {
  const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  return Promise.all(names.map(async name => {
    const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);
    if (!match) throw new Error(`Invalid migration name: ${name}`);
    return { version: Number(match[1]), name, sql: await readFile(new URL(name, directory), 'utf8') };
  }));
}

/** One serialized transaction: validate all history before applying any new SQL.
 * Existing migration files are immutable. An untracked, manually installed schema
 * is never silently adopted or reset; an operator must reconcile its provenance.
 */
export async function migrate(database: Pool, supplied?: readonly Migration[]): Promise<void> {
  const migrations = supplied ?? await loadMigrations();
  const entries = migrations.map((migration, index) => {
    if (migration.version !== index + 1 || !/^\d{3}_[a-z0-9_]+\.sql$/.test(migration.name) || Number(migration.name.slice(0, 3)) !== migration.version) throw new Error('Migration order must be contiguous from 001');
    // Git autocrlf changes checkout bytes, not migration content. Hash canonical
    // LF text so the same immutable migration has one checksum across hosts.
    return { ...migration, checksum: createHash('sha256').update(migration.sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex') };
  });
  if (entries.length === 0) throw new Error('Migration history cannot be empty');
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    // Transaction-scoped lock also serializes creation of the ledger itself.
    await client.query('SELECT pg_advisory_xact_lock(1769170285, 1)');
    await client.query(`CREATE TABLE IF NOT EXISTS migration_history (
      version INTEGER PRIMARY KEY CHECK (version > 0),
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    const history = await client.query<{ version: number; name: string; checksum: string }>('SELECT version, name, checksum FROM migration_history ORDER BY version');
    for (const [index, applied] of history.rows.entries()) {
      const expected = entries[index];
      if (!expected || applied.version !== expected.version || applied.name !== expected.name) throw new Error('Migration history does not match the ordered source files');
      if (applied.checksum !== expected.checksum) throw new Error(`Migration checksum mismatch: ${applied.name}`);
    }
    for (const entry of entries.slice(history.rows.length)) {
      await client.query(entry.sql);
      await client.query('INSERT INTO migration_history (version, name, checksum) VALUES ($1, $2, $3)', [entry.version, entry.name, entry.checksum]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for explicit migration');
  const database = createMigrationPool();
  try { await migrate(database); console.log('Database migrations applied'); }
  catch { console.error('Database migration failed; schema was not reset'); process.exitCode = 1; }
  finally { await database.end(); }
}
