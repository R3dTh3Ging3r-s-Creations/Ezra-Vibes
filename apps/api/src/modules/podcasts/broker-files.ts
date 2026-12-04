import { constants, openSync, closeSync, fstatSync, readSync, lstatSync } from 'node:fs';
import { posix } from 'node:path';

export class BrokerConfigurationError extends Error {
  constructor() { super('PODCAST_BROKER_CONFIGURATION_UNAVAILABLE'); }
}
export function requireBrokerPlatform() {
  if (process.platform !== 'linux' || !process.getuid || process.getuid() === 0) throw new BrokerConfigurationError();
}
export function brokerId(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new BrokerConfigurationError();
  return Number(value);
}
function absolutePath(path: string) {
  if (!path.startsWith('/') || path.includes('\0') || posix.normalize(path) !== path || path === '/') throw new BrokerConfigurationError();
}
/** Linux openat equivalent via procfs: each child is opened relative to a pinned
 * directory descriptor with O_NOFOLLOW. Trusted owners must not mutate paths.
 * No directory in the chain may be group/world writable, even with sticky bit. */
export function openBrokerDirectory(path: string, owner: number): number {
  requireBrokerPlatform(); absolutePath(path);
  let fd = openSync('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of path.slice(1).split('/')) {
      const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd); fd = next;
      const stat = fstatSync(fd);
      if (!stat.isDirectory() || ![0, owner].includes(stat.uid) || (stat.mode & 0o022) !== 0) throw new BrokerConfigurationError();
    }
    return fd;
  } catch { closeSync(fd); throw new BrokerConfigurationError(); }
}
/** Secrets are regular bounded files opened once, never stat-then-read by name.
 * Socket checks deliberately use different rules; sockets are not secret files. */
export function readBrokerSecret(path: string, group: number): string {
  requireBrokerPlatform(); absolutePath(path);
  const directory = openBrokerDirectory(posix.dirname(path), process.getuid!());
  let fd: number | undefined;
  try {
    fd = openSync(`/proc/self/fd/${directory}/${posix.basename(path)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (!stat.isFile() || ![0, process.getuid!()].includes(stat.uid) || ![0o400, 0o440].includes(mode) || (mode === 0o440 && stat.gid !== group) || stat.size < 1 || stat.size > 4096) throw new BrokerConfigurationError();
    const bytes = Buffer.alloc(4097); const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (size !== stat.size || size > 4096) throw new BrokerConfigurationError();
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)).trim();
    if (!value || /[\x00-\x20\x7f]/.test(value)) throw new BrokerConfigurationError();
    return value;
  } catch { throw new BrokerConfigurationError(); }
  finally { if (fd !== undefined) closeSync(fd); closeSync(directory); }
}
export function openSocketDirectory(socketPath: string, owner: number, group: number): number {
  absolutePath(socketPath);
  if (socketPath.length > 100 || posix.basename(socketPath) !== 'broker.sock') throw new BrokerConfigurationError();
  const fd = openBrokerDirectory(posix.dirname(socketPath), owner);
  const stat = fstatSync(fd);
  if (stat.uid !== owner || stat.gid !== group || (stat.mode & 0o7777) !== 0o750) { closeSync(fd); throw new BrokerConfigurationError(); }
  return fd;
}
export function assertBrokerSocket(socketPath: string, owner: number, group: number) {
  const fd = openSocketDirectory(socketPath, owner, group);
  try {
    const stat = lstatSync(`/proc/self/fd/${fd}/broker.sock`);
    if (!stat.isSocket() || stat.uid !== owner || stat.gid !== group || (stat.mode & 0o7777) !== 0o660) throw new BrokerConfigurationError();
  } catch { throw new BrokerConfigurationError(); } finally { closeSync(fd); }
}
