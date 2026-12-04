import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { hasCompleteMp3Frame } from './mp3-frame.mjs';

export class InvalidLegacyConversionCache extends Error {}

const hashPattern = /^[a-f0-9]{64}$/;

/** The cache key comes from a validated source content hash, never from the URL. */
export class ConversionCache {
  readonly directory: string;
  constructor(directory: string) {
    if (!isAbsolute(directory)) throw new Error('Conversion cache must be an absolute path');
    this.directory = resolve(directory);
  }
  pathFor(contentHash: string): string {
    if (!hashPattern.test(contentHash)) throw new Error('Invalid conversion cache key');
    return join(this.directory, `${contentHash}.mp3`);
  }
  async open(contentHash: string): Promise<{ handle: FileHandle; size: number } | null> {
    const root = await realpath(this.directory).catch(() => null);
    if (!root || root !== this.directory) return null;
    const directoryStat = await lstat(root);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return null;
    const path = this.pathFor(contentHash);
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || await realpath(path) !== path || !await hasCompleteMp3Frame(handle, stat.size)) {
        throw new InvalidLegacyConversionCache();
      }
      const opened = handle;
      handle = undefined;
      return { handle: opened, size: stat.size };
    } catch (error) {
      if (!handle && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new InvalidLegacyConversionCache();
    } finally { await handle?.close().catch(() => {}); }
  }
}
