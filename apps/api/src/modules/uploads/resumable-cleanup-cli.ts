import {nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import {createDatabasePool} from '../../db/pool.js';
import {parseLibraryRootsConfig} from '../library/library-config.js';
import {createLinuxMountVerifier} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {QuarantineRemover} from './quarantine-remover.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {runAbandonedUploadCleanupPass} from './resumable-cleanup-pass.js';
import {runCleanupOperator} from './resumable-cleanup-operator.js';
import {ResumableSessionStore} from './resumable-session-store.js';

const refuse = (): never => { throw Error('Upload cleanup was not admitted'); };
const maxConfigBytes = 64 * 1024;

async function readProtectedConfig(path: string | undefined): Promise<Buffer> {
  if (!path || !isAbsolute(path) || path !== resolve(path) || await realpath(path) !== path) return refuse();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.uid !== 0 || before.nlink !== 1 || (before.mode & 0o022)
      || before.size < 1 || before.size > maxConfigBytes) return refuse();
    const data = Buffer.alloc(before.size + 1);
    const {bytesRead} = await file.read(data, 0, data.length, 0);
    const after = await file.stat();
    const named = await lstat(path);
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs || !named.isFile() || named.dev !== before.dev || named.ino !== before.ino) return refuse();
    return data.subarray(0, bytesRead);
  } finally { await file.close(); }
}

const contains = (a: string, b: string): boolean => {
  const sub = relative(a, b);
  return sub === '' || (sub !== '..' && !sub.startsWith('..' + sep) && !isAbsolute(sub));
};
async function requireCanonicalDirectory(path: string): Promise<void> {
  if (path !== resolve(path) || await realpath(path) !== path || !(await lstat(path)).isDirectory()) refuse();
}

async function main(): Promise<void> {
  let attestation: unknown;
  const verify = createLinuxMountVerifier({readAttestation: async () => attestation});
  const result = await runCleanupOperator(process.argv.slice(2), process.env, {
    async loadRoots() {
      if (process.platform !== 'linux' || !process.getuid?.()) return refuse();
      const library = parseLibraryRootsConfig(await readProtectedConfig(process.env.MEDIA_LIBRARY_ROOTS_FILE));
      if (!library?.length) return refuse();
      const quarantine = JSON.parse((await readProtectedConfig(process.env.MEDIA_UPLOAD_CLEANUP_QUARANTINE_FILE)).toString('utf8'));
      if (!quarantine || typeof quarantine !== 'object' || Array.isArray(quarantine)
        || Object.keys(quarantine).sort().join(',') !== 'canonicalPath,expectedFilesystemUuid,id,kind,mountPath,purpose'
        || quarantine.purpose !== 'quarantine'
        || !parseLibraryRootsConfig(Buffer.from(JSON.stringify([{...quarantine, purpose: 'library'}])))) return refuse();
      attestation = JSON.parse((await readProtectedConfig(process.env.MEDIA_MOUNT_ATTESTATION_FILE)).toString('utf8'));
      return {library:library.flatMap(nativeLibraryRoots), quarantine: quarantine as QuarantineRoot};
    },
    async attest(root) {
      if(root.identityMode) return refuse();
      await requireCanonicalDirectory(root.mountPath);
      await requireCanonicalDirectory(root.canonicalPath);
      if (!contains(root.mountPath, root.canonicalPath)) return refuse();
      if (root.purpose === 'quarantine') {
        const directory = await lstat(root.canonicalPath);
        if (directory.uid !== process.getuid?.() || (directory.mode & 0o077)) return refuse();
      }
      await verify({...root, purpose: 'library'} as NativeLibraryRoot);
    },
    async apply(roots, options, databaseUrl) {
      // Constructor rejects overlap before opening the one explicitly named DB.
      const remover = new QuarantineRemover({quarantineRoot: roots.quarantine, libraryRoots: roots.library,
        verifyMount: root => verify({...root, purpose: 'library'})});
      const database = createDatabasePool(databaseUrl);
      try {
        return await runAbandonedUploadCleanupPass({store: new ResumableSessionStore(database), remover, ...options});
      } finally { await database.end(); }
    },
  });
  console.log(JSON.stringify(result));
  if (result.failed > 0) process.exitCode = 2;
}
void main().catch(() => {
  console.error('Upload cleanup refused or aborted; no credentials or paths were logged.');
  process.exitCode = 1;
});
