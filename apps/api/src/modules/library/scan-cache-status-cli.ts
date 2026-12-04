import { createDatabasePool } from '../../db/pool.js';
import { currentScanCachePolicy, scanCacheEnabled } from './scan-cache-runtime.js';
import { readScanCacheStatus, type ScanCacheStatus } from './scan-cache-status.js';

async function status(environment: NodeJS.ProcessEnv): Promise<ScanCacheStatus> {
  if (!scanCacheEnabled(environment)) {
    return { state: 'disabled', nextStep: 'Persistent metadata reuse is not enabled in this configuration.' };
  }
  const url = environment.DATABASE_URL;
  if (!url) return { state: 'unavailable', nextStep: 'Run with the target API database configuration.' };
  const parserPolicy = currentScanCachePolicy();
  const database = createDatabasePool(url);
  try {
    return await readScanCacheStatus(database, parserPolicy);
  } finally {
    await database.end();
  }
}

try {
  const report = await status(process.env);
  console.log(JSON.stringify(report));
  if (report.state === 'unavailable') process.exitCode = 1;
  if (report.state === 'policy_mismatch') process.exitCode = 2;
} catch {
  console.log(JSON.stringify({
    state: 'unavailable',
    nextStep: 'Verify the scan cache setting and ensure this API build includes its parser and dependency lockfile.',
  }));
  process.exitCode = 1;
}
