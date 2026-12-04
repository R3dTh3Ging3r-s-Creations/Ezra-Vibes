import {isNativeUnion,nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rm, lstat, readFile, rename, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { JsonValue } from '../library/media-types.js';
import type { LibraryRoot } from '../library/scanner.js';
import { verifyLinuxMount, type MountIdentity } from '../library/mount-verifier.js';
import { readMetadata, MetadataReadError, MetadataTimeout, MetadataLimit, UnsupportedMedia, InvalidMedia, type MetadataReader } from '../library/metadata-reader.js';
import { containerMatchesExtension, normalizedAudioExtension } from '../media/format-policy.js';

export type UploadState = 'pending' | 'rejected' | 'approved';
export type UploadValidationError = 'invalid_audio' | 'extension_mismatch';
export interface UploadRecord {
  id: string;
  ownerProfileId: string | null;
  state: UploadState;
  quarantineName: string;
  originalFilename: string;
  extension: string;
  sizeBytes: number;
  contentHash: string;
  backupConfirmed: boolean;
  title: string;
  metadata: JsonValue;
  validationError: UploadValidationError | null;
  reviewedByProfileId?: string | null;
  mediaItemId?: string | null;
  publishedAt?: string | null;
  sourceRootId?: string | null;
  sourceRelativePath?: string | null;
  createdAt?: string;
}
export interface UploadPromotion { rootId: string; relativePath: string; }
export interface UploadStore {
  create(record: UploadRecord): Promise<void>;
  get(id: string): Promise<UploadRecord | null>;
  listReviewQueue(): Promise<UploadRecord[]>;
  approve(id: string, reviewerProfileId: string, source: UploadPromotion): Promise<{ mediaItemId: string }>;
  publish(id: string, publishFile: (record: UploadRecord) => Promise<void>): Promise<{ mediaItemId: string }>;
  reject(id: string, reviewerProfileId: string): Promise<void>;
}
export class UploadRequestError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const maximumBytes = 2 * 1024 * 1024 * 1024;
const safeDisplayName = (input: string): string | null => {
  const basename = input.replace(/\\/g, '/').split('/').at(-1)?.trim();
  if (!basename || basename.length > 255 || /[\u0000-\u001f\u007f]/.test(basename) || basename === '.' || basename === '..') return null;
  return basename;
};
const isWithin = (parent: string, candidate: string) => {
  const child = relative(resolve(parent), resolve(candidate));
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
};
async function descriptorMount(handle: FileHandle, identity: MountIdentity | void) {
  if (!identity || process.platform !== 'linux') return;
  const fdInfo = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
  if (fdInfo.match(/^mnt_id:\s*(\d+)$/m)?.[1] !== identity.mountId) throw new Error('Approved media mount changed');
}

export class UploadService {
  private readonly approvedRoot: NativeLibraryRoot | undefined;
  private readonly maxBytes: number;
  private readonly verifyMount: (root: NativeLibraryRoot) => Promise<MountIdentity | void>;
  constructor(private readonly options: {
    quarantineDirectory: string;
    roots: readonly LibraryRoot[];
    approvedRootId: string;
    store: UploadStore;
    verifyMount?: (root: NativeLibraryRoot) => Promise<MountIdentity | void>;
    metadataReader?: MetadataReader;
    maxBytes?: number;
  }) {
    this.approvedRoot = options.roots.find((root):root is NativeLibraryRoot => !isNativeUnion(root) && root.id === options.approvedRootId && root.purpose === 'library');
    this.maxBytes = options.maxBytes ?? maximumBytes;
    this.verifyMount = options.verifyMount ?? verifyLinuxMount;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1 || this.maxBytes > maximumBytes) throw new Error('Invalid upload limit');
    if (!isAbsolute(options.quarantineDirectory) || !this.approvedRoot) throw new Error('Upload storage is not configured');
  }
  async accept(input: { ownerProfileId: string; filename: string; backupConfirmed: boolean; body: Readable }): Promise<{ uploadId: string; state: 'pending' }> {
    if (!input.backupConfirmed) throw new UploadRequestError(400, 'Confirm that you retain an original backup');
    const displayName = safeDisplayName(input.filename);
    if (!displayName) throw new UploadRequestError(400, 'Invalid audio filename');
    const extension = normalizedAudioExtension(displayName);
    if (!extension) throw new UploadRequestError(415, 'Unsupported audio format');
    if (!input.body || typeof input.body[Symbol.asyncIterator] !== 'function') throw new UploadRequestError(400, 'Expected an audio stream');
    const id = randomUUID();
    const quarantineName = id;
    const staging = await this.stage(input.body, id);
    let recordWasCreated = false;
    try {
      let title = 'Rejected audio upload';
      let metadata: JsonValue = {};
      let validationError: UploadValidationError | null = null;
      const file = await open(staging.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const parsed = await (this.options.metadataReader ?? readMetadata)(file, staging.size, 5 * 60_000);
        title = parsed.title;
        metadata = parsed.metadata;
        const container = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata) && typeof metadata.container === 'string' ? metadata.container : '';
        if (!containerMatchesExtension(extension, container)) validationError = 'extension_mismatch';
      } catch (error) {
        if (error instanceof MetadataLimit) throw new UploadRequestError(422, 'Audio metadata exceeds a processing limit and could not be verified. The upload was not saved; keep your original file.');
        if (error instanceof UnsupportedMedia || error instanceof InvalidMedia || error instanceof MetadataReadError || error instanceof MetadataTimeout) validationError = 'invalid_audio';
        else throw error;
      } finally { await file.close(); }
      const record: UploadRecord = {
        id, ownerProfileId: input.ownerProfileId, state: validationError ? 'rejected' : 'pending', quarantineName,
        originalFilename: displayName, extension, sizeBytes: staging.size, contentHash: staging.contentHash,
        backupConfirmed: true, title, metadata, validationError, reviewedByProfileId: null,
      };
      await this.options.store.create(record);
      recordWasCreated = true;
      if (validationError) throw new UploadRequestError(422, 'Uploaded file is not valid audio for its extension');
      return { uploadId: id, state: 'pending' };
    } catch (error) {
      if (!recordWasCreated) await rm(staging.path, { force: true }).catch(() => {});
      throw error;
    }
  }

  sourceFor(record: UploadRecord): UploadPromotion {
    if (!this.approvedRoot) throw new Error('Approved media root unavailable');
    return { rootId: this.approvedRoot.id, relativePath: `${record.id}${record.extension}` };
  }

  /** The final, supported-extension filename appears only after a complete copy
   * has been verified and the approved catalog transaction has committed.
   */
  async publish(record: UploadRecord): Promise<void> {
    const root = this.approvedRoot;
    if (!root) throw new Error('Approved media root unavailable');
    const expectedSource = this.sourceFor(record);
    if (record.sourceRootId !== expectedSource.rootId || record.sourceRelativePath !== expectedSource.relativePath) throw new Error('Approved media source unavailable');
    const identity = await this.verifyMount(root);
    const rootPath = resolve(root.canonicalPath);
    if (await realpath(rootPath).catch(() => null) !== rootPath || (await lstat(rootPath)).isSymbolicLink()) throw new Error('Approved media root unavailable');
    const rootHandle = await open(rootPath, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const relativePath = `${record.id}${record.extension}`;
    const tempName = `.${record.id}.${randomUUID()}.promotion`;
    const childPath = (name: string) => process.platform === 'linux' ? join(`/proc/self/fd/${rootHandle.fd}`, name) : join(rootPath, name);
    const temporaryPath = childPath(tempName);
    try {
      const rootStat = await rootHandle.stat();
      await descriptorMount(rootHandle, identity);
      if (!rootStat.isDirectory()) throw new Error('Approved media root unavailable');
      const finalPath = childPath(relativePath);
      const quarantine = await this.quarantinePath(record.quarantineName);
      const sourceStat = await lstat(quarantine);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size !== record.sizeBytes) throw new Error('Quarantined upload unavailable');
      try {
        const existing = await open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const info = await existing.stat();
          if (info.isFile() && info.size === record.sizeBytes && await hashHandle(existing, info.size) === record.contentHash) return;
          throw new Error('Approved media destination conflict');
        } finally { await existing.close(); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const input = await open(quarantine, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let output: FileHandle;
      try { output = await open(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
      catch (error) { await input.close().catch(() => {}); throw error; }
      const hash = createHash('sha256');
      let copiedBytes = 0;
      try {
        await descriptorMount(rootHandle, identity);
        for (let position = 0; position < record.sizeBytes;) {
          const buffer = Buffer.alloc(Math.min(64 * 1024, record.sizeBytes - position));
          const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
          if (!bytesRead) throw new Error('Quarantined upload changed');
          const chunk = buffer.subarray(0, bytesRead);
          hash.update(chunk);
          let written = 0;
          while (written < chunk.length) {
            const result = await output.write(chunk, written, chunk.length - written, null);
            if (result.bytesWritten < 1) throw new Error('Promotion write failed');
            written += result.bytesWritten;
          }
          copiedBytes += bytesRead;
          position += bytesRead;
        }
        await output.sync();
        if (copiedBytes !== record.sizeBytes || hash.digest('hex') !== record.contentHash) throw new Error('Quarantined upload changed');
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
      } finally { await input.close().catch(() => {}); await output.close().catch(() => {}); }
      await descriptorMount(rootHandle, identity);
      try { await rename(temporaryPath, finalPath); }
      catch (error) {
        const existing = await open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
        if (!existing) { await rm(temporaryPath, { force: true }).catch(() => {}); throw error; }
        try {
          const info = await existing.stat();
          if (!info.isFile() || info.size !== copiedBytes || await hashHandle(existing, info.size) !== record.contentHash) throw error;
        } finally { await existing.close(); await rm(temporaryPath, { force: true }).catch(() => {}); }
      }
      await rm(temporaryPath, { force: true }).catch(() => {});
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
      await rootHandle.close().catch(() => {});
    }
  }

  async quarantinePath(name: string): Promise<string> {
    if (!/^[0-9a-f-]{36}$/.test(name)) throw new Error('Upload unavailable');
    const directory = resolve(this.options.quarantineDirectory);
    if (this.options.roots.flatMap(nativeLibraryRoots).some(root => isWithin(root.canonicalPath, directory))) throw new Error('Upload quarantine must be outside library roots');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (await realpath(directory).catch(() => null) !== directory || !(await lstat(directory)).isDirectory()) throw new Error('Upload quarantine unavailable');
    for (const root of this.options.roots.flatMap(nativeLibraryRoots)) {
      const actualRoot = await realpath(root.canonicalPath).catch(() => resolve(root.canonicalPath));
      if (isWithin(actualRoot, directory)) throw new Error('Upload quarantine must be outside library roots');
    }
    return join(directory, name);
  }

  private async stage(body: Readable, id: string): Promise<{ path: string; size: number; contentHash: string }> {
    const path = await this.quarantinePath(id);
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of body) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (size + bytes.length > this.maxBytes) throw new UploadRequestError(413, 'Upload exceeds the per-file size limit');
        size += bytes.length;
        hash.update(bytes);
        let offset = 0;
        while (offset < bytes.length) {
          const result = await file.write(bytes, offset, bytes.length - offset, null);
          if (result.bytesWritten < 1) throw new Error('Upload write failed');
          offset += result.bytesWritten;
        }
      }
      if (size === 0) throw new UploadRequestError(422, 'Uploaded file is empty');
      await file.sync();
      await file.close();
      return { path, size, contentHash: hash.digest('hex') };
    } catch (error) {
      await file.close().catch(() => {});
      await rm(path, { force: true }).catch(() => {});
      throw error;
    }
  }
}

async function hashHandle(handle: FileHandle, size: number): Promise<string> {
  const hash = createHash('sha256');
  for (let offset = 0; offset < size;) {
    const buffer = Buffer.alloc(Math.min(64 * 1024, size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new Error('Media source changed');
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest('hex');
}
