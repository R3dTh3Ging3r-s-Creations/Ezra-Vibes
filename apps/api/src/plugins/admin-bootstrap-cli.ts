import { createDatabasePool } from '../db/pool.js';
import { bootstrapFirstAdminFromEnvironment } from './admin-bootstrap.js';

// Host-only entrypoint; deliberately no HTTP registration and no token arguments.
const database = createDatabasePool();
try {
  if (process.stdin.isTTY || process.argv.length > 2) throw new Error('Unavailable');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString();
    if (input.length > 16_384) throw new Error('Unavailable');
  }
  const changed = await bootstrapFirstAdminFromEnvironment(database, { headers: { 'cf-access-jwt-assertion': input.trim() } });
  process.stdout.write(changed ? 'First administrator created.\n' : 'Bootstrap already closed.\n');
} catch {
  process.stderr.write('Administrator bootstrap unavailable; check protected identity and grant configuration.\n');
  process.exitCode = 1;
} finally { await database.end(); }
