import type {LibraryRoot} from '../library/scanner.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';

type Roots = {library: readonly LibraryRoot[]; quarantine: QuarantineRoot};
type Options = {limit: number; after: string | null};
type Dependencies<T> = {
  loadRoots: () => Promise<Roots>;
  attest: (root: LibraryRoot | QuarantineRoot) => Promise<void>;
  apply: (roots: Roots, options: Options, databaseUrl: string) => Promise<T>;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const refuse = (): never => { throw Error('Upload cleanup was not admitted'); };

export async function runCleanupOperator<T>(args: readonly string[], env: NodeJS.ProcessEnv, deps: Dependencies<T>): Promise<T> {
  const databaseUrl = env.MEDIA_UPLOAD_CLEANUP_DATABASE_URL;
  if (env.MEDIA_UPLOAD_CLEANUP_ENABLED !== 'true' || !databaseUrl || !/^postgres(?:ql)?:\/\//.test(databaseUrl)) return refuse();
  let connection: URL;
  try { connection = new URL(databaseUrl); } catch { return refuse(); }
  if (!connection.hostname || !connection.username || connection.pathname.length < 2) return refuse();
  if ((args.length !== 3 && args.length !== 5) || args[0] !== '--apply' || args[1] !== '--limit'
    || !/^(?:[1-9][0-9]?|100)$/.test(args[2] ?? '')) return refuse();
  const after = args.length === 5 ? args[4] : null;
  if (after !== null && (args[3] !== '--after' || !after || !uuid.test(after))) return refuse();

  const roots = await deps.loadRoots();
  if (!roots.library.length || roots.library.some(root => root.id === roots.quarantine.id)) return refuse();
  for (const root of [...roots.library, roots.quarantine]) await deps.attest(root);
  return deps.apply(roots, {limit: Number(args[2]), after}, databaseUrl);
}
