import { DEFAULT_METADATA_CACHE_LIMITS } from './persistent-metadata-cache.js';

type BudgetReader = { query(sql: string): Promise<{ rows: unknown[] }> };

export type ScanCacheStatus = {
  state: 'disabled' | 'empty' | 'ready' | 'policy_mismatch' | 'unavailable';
  nextStep: string;
  entries?: number;
  bytes?: number;
  maxEntries?: number;
  maxBytes?: number;
};

export async function readScanCacheStatus(database: BudgetReader, parserPolicy: string): Promise<ScanCacheStatus> {
  const unavailable: ScanCacheStatus = {
    state: 'unavailable',
    nextStep: 'Verify database connectivity and that the metadata cache schema is installed.',
  };
  try {
    const result = await database.query(
      'SELECT active_policy, entries, bytes FROM metadata_parse_cache_budget WHERE singleton = true',
    );
    if (result.rows.length !== 1) return unavailable;
    const row = result.rows[0];
    if (!row || typeof row !== 'object') return unavailable;
    const { active_policy: active, entries, bytes: rawBytes } = row as Record<string, unknown>;
    const bytes = typeof rawBytes === 'string' && /^\d{1,8}$/.test(rawBytes) ? Number(rawBytes) : rawBytes;
    if (
      (active !== null && (typeof active !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(active))) ||
      typeof entries !== 'number' || !Number.isSafeInteger(entries) || entries < 0 || entries > 50_000 ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 64 * 1024 * 1024 ||
      (active === null && (entries !== 0 || bytes !== 0))
    ) return unavailable;

    const capacity = { entries, bytes, ...DEFAULT_METADATA_CACHE_LIMITS };
    if (active === null) {
      return { state: 'empty', nextStep: 'The first accepted cache write claims the parser policy.', ...capacity };
    }
    if (active !== parserPolicy) {
      return {
        state: 'policy_mismatch',
        nextStep: 'Scans parse metadata without reuse. Follow the reviewed offline reset procedure before reusing this cache; do not reset while scans or competing app versions run.',
        ...capacity,
      };
    }
    return { state: 'ready', nextStep: 'The stored parser policy matches this build.', ...capacity };
  } catch {
    return unavailable;
  }
}
