import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type {NativeLibraryRoot as LibraryRoot} from './root-config.js';

const execute = promisify(execFile);
export interface MountIdentity { mountId: string }
interface MountedFilesystem { target?: string; uuid?: string | null; id?: string | number; 'maj:min'?: string }
interface MountTable { filesystems?: MountedFilesystem[] }
interface AttestedRoot { id: string; expectedFilesystemUuid: string; majorMinor: string }
interface MountAttestation { schemaVersion: number; generatedAt: number; roots: AttestedRoot[] }
const within = (parent: string, path: string) => {
  const suffix = relative(resolve(parent), resolve(path));
  return suffix === '' || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix));
};
async function readHostAttestation(): Promise<unknown> {
  const file = process.env.MEDIA_MOUNT_ATTESTATION_FILE;
  if (!file || !isAbsolute(file)) throw new Error('Mount identity unavailable');
  return JSON.parse(await readFile(file, 'utf8'));
}
function attestedMajorMinor(value: unknown, root: LibraryRoot): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Mount identity unavailable');
  const attestation = value as Partial<MountAttestation>;
  if (attestation.schemaVersion !== 1 || !Number.isSafeInteger(attestation.generatedAt) || !Array.isArray(attestation.roots) || !attestation.roots.length) throw new Error('Mount identity unavailable');
  const ids = new Set<string>();
  for (const item of attestation.roots) {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'expectedFilesystemUuid,id,majorMinor') throw new Error('Mount identity unavailable');
    if (typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) || ids.has(item.id)
      || typeof item.expectedFilesystemUuid !== 'string' || !/^[a-f0-9-]{4,128}$/i.test(item.expectedFilesystemUuid)
      || typeof item.majorMinor !== 'string' || !/^[0-9]+:[0-9]+$/.test(item.majorMinor)) throw new Error('Mount identity unavailable');
    ids.add(item.id);
  }
  const matches = attestation.roots.filter(item => item.id === root.id);
  if (matches.length !== 1 || matches[0]!.expectedFilesystemUuid.toLowerCase() !== root.expectedFilesystemUuid.toLowerCase()) throw new Error('Mount identity changed');
  return matches[0]!.majorMinor;
}
/** Read the OS mount table, never a marker file on the untrusted current path.
 * Docker hides UUIDs on bind mounts. In that case a root-owned host preflight
 * attestation maps the configured UUID to its block device; the container still
 * verifies the live device number and mount ID on every file descriptor.
 */
export function createLinuxMountVerifier({ platform = process.platform, readMountTable = async (): Promise<MountTable> => {
  const { stdout } = await execute('/usr/bin/findmnt', ['--json', '--list', '--output', 'TARGET,UUID,ID,MAJ:MIN'], { timeout: 2000, maxBuffer: 256 * 1024, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  return JSON.parse(stdout);
}, readAttestation = readHostAttestation }: { platform?: NodeJS.Platform; readMountTable?: () => Promise<MountTable>; readAttestation?: () => Promise<unknown> } = {}) {
  return async (root: LibraryRoot): Promise<MountIdentity> => {
    if (!root.expectedFilesystemUuid || !root.mountPath || !isAbsolute(root.mountPath) || !isAbsolute(root.canonicalPath)) throw new Error('Missing mount identity');
    if (platform !== 'linux') throw new Error('Unsupported mount verifier platform');
    let table: MountTable;
    try { table = await readMountTable(); } catch { throw new Error('Mount identity unavailable'); }
    const mounts = table.filesystems;
    if (!Array.isArray(mounts) || mounts.some(mount => !mount || !mount.target || !isAbsolute(mount.target) || !/^[0-9]+$/.test(String(mount.id)))) throw new Error('Mount identity unavailable');
    let attestation: unknown;
    let attestationRead = false;
    const matchesUuid = async (mount: MountedFilesystem) => {
      if (typeof mount.uuid === 'string' && mount.uuid.length > 0) return mount.uuid.toLowerCase() === root.expectedFilesystemUuid.toLowerCase();
      if (!attestationRead) {
        try { attestation = await readAttestation(); }
        catch { throw new Error('Mount identity unavailable'); }
        attestationRead = true;
      }
      const majorMinor = attestedMajorMinor(attestation, root);
      return mount['maj:min'] === majorMinor;
    };
    const pinned = mounts.filter(mount => resolve(mount.target!) === resolve(root.mountPath));
    if (pinned.length !== 1 || !(await matchesUuid(pinned[0]!))) throw new Error('Mount identity changed');
    // A child mount (even the same UUID/device via bind) cannot inherit trust.
    const containing = mounts.filter(mount => within(mount.target!, root.canonicalPath)).sort((a, b) => b.target!.length - a.target!.length);
    if (!containing.length || String(containing[0]!.id) !== String(pinned[0]!.id) || resolve(containing[0]!.target!) !== resolve(root.mountPath) || !(await matchesUuid(containing[0]!))) throw new Error('Mount identity changed');
    if (mounts.some(mount => resolve(mount.target!) !== resolve(root.canonicalPath) && within(root.canonicalPath, mount.target!))) throw new Error('Unapproved nested mount');
    return { mountId: String(pinned[0]!.id) };
  };
}
export const verifyLinuxMount = createLinuxMountVerifier();
