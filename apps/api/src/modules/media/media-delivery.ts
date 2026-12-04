import {isNativeUnion,validLibraryRoot,type NativeLibraryRoot} from '../library/root-config.js';
import {openNativeUnionSource,type UnionSourceOptions} from '../library/native-union-source.js';
import { constants } from 'node:fs';
import { lstat, open, realpath, readFile, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { Pool } from 'pg';
import type { MediaItem, JsonValue } from '../library/media-types.js';
import { verifyLinuxMount, type MountIdentity } from '../library/mount-verifier.js';
import type { LibraryRoot } from '../library/scanner.js';
import {SnapshotUnavailable,type VerifiedSnapshotPool,type VerifiedSnapshot} from './verified-snapshot.js';
import type {VerifiedConversionClient} from './verified-conversion-client.js';
import { ConversionCache, InvalidLegacyConversionCache } from './conversion-cache.js';
import type { ConversionClient } from './conversion-client.js';
import { mediaTypeForExtension, normalizedAudioExtension } from './format-policy.js';

export interface MediaSource extends MediaItem {
  contentHash: string | null;
  rootId: string;
  relativePath: string;
}
export interface MediaSourceRepository { resolve(mediaId: string): Promise<MediaSource[]> }
export interface OpenedMedia { handle: FileHandle; size: number; mimeType: string; etag: string; release?:()=>Promise<void>; verifiedPreparation?:boolean; verifiedConversion?:boolean; }
export type SecureSourceOpener = (root: LibraryRoot, relativePath: string) => Promise<{ handle: FileHandle; size: number; validate?:()=>Promise<void> }>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const contentHashPattern = /^[a-f0-9]{64}$/;
const safeRelative = (value: string) => {
  if (!value || value.startsWith('/') || value.includes('\\') || value.includes('\0')) return null;
  const parts = value.split('/');
  return parts.every(part => part && part !== '.' && part !== '..' && !part.includes(':')) ? parts : null;
};

async function descriptorMount(handle: FileHandle, expected: MountIdentity | void) {
  if (!expected || process.platform !== 'linux') return;
  const fdInfo = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
  if (fdInfo.match(/^mnt_id:\s*(\d+)$/m)?.[1] !== expected.mountId) throw new Error('Source mount changed');
}

/** Linux-only path traversal using an open directory descriptor per component.
 * No request-supplied path is ever opened; every component rejects symlinks
 * and must remain on the pinned library mount.
 */
export async function openSecureLibrarySource(root: LibraryRoot, relativePath: string, { verifyMount = verifyLinuxMount, ...unionOptions }: UnionSourceOptions = {}): Promise<{ handle: FileHandle; size: number; validate?:()=>Promise<void> }> {
  if(isNativeUnion(root))return openNativeUnionSource(root,relativePath,{verifyMount,...unionOptions});
  if(root.identityMode!==undefined)throw new Error('Invalid media root identity mode');
  const parts = safeRelative(relativePath);
  if (!parts || !isAbsolute(root.canonicalPath) || !isAbsolute(root.mountPath)) throw new Error('Invalid media source');
  if (process.platform !== 'linux') throw new Error('Unsupported media source platform');
  const identity = await verifyMount(root); // Must precede filesystem access.
  const canonical = resolve(root.canonicalPath);
  if (await realpath(canonical) !== canonical || (await lstat(canonical)).isSymbolicLink()) throw new Error('Invalid media root');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let directory: FileHandle | undefined;
  let current: FileHandle | undefined;
  try {
    directory = await open(canonical, flags | constants.O_DIRECTORY);
    const rootStat = await directory.stat();
    await descriptorMount(directory, identity);
    if (!rootStat.isDirectory()) throw new Error('Invalid media root');
    for (const [index, part] of parts.entries()) {
      const final = index === parts.length - 1;
      const child = await open(join(`/proc/self/fd/${(current ?? directory).fd}`, part), flags | (final ? 0 : constants.O_DIRECTORY));
      try {
        const stat = await child.stat();
        await descriptorMount(child, identity);
        if ((!final && !stat.isDirectory()) || (final && !stat.isFile()) || stat.dev !== rootStat.dev) throw new Error('Invalid media source');
        if (current) await current.close();
        current = child;
      } catch (error) {
        // Until ownership transfers to current, the outer finally cannot see child.
        await child.close().catch(() => {});
        throw error;
      }
    }
    if (!current) throw new Error('Invalid media source');
    await descriptorMount(current, identity);
    const size = (await current.stat()).size;
    if (size < 1) throw new Error('Invalid media source');
    const handle = current;
    current = undefined;
    return { handle, size };
  } finally {
    await current?.close().catch(() => {});
    await directory?.close().catch(() => {});
  }
}

export class PostgresMediaSourceRepository implements MediaSourceRepository {
  private readonly configuredRootIds: string[];
  constructor(private readonly database: Pool, configuredRootIds: readonly string[]) { this.configuredRootIds = [...configuredRootIds]; }
  async resolve(mediaId: string): Promise<MediaSource[]> {
    if (this.configuredRootIds.length === 0) return [];
    const result = await this.database.query<MediaSource>(`SELECT m.id, m.kind, m.title, m.metadata, m.availability,
      m.content_sha256 AS "contentHash", s.root_id AS "rootId", s.relative_path AS "relativePath"
      FROM media_items m JOIN source_files s ON s.media_item_id = m.id
      WHERE m.id = $1 AND m.availability = 'ready' AND s.present = true AND s.root_id = ANY($2::text[])
      ORDER BY s.root_id, s.relative_path`, [mediaId, this.configuredRootIds]);
    return result.rows;
  }
}

export class MediaDeliveryService {
  private readonly roots: Map<string, LibraryRoot>;
  private readonly opener: SecureSourceOpener;
  constructor(private readonly options: {
    roots: readonly LibraryRoot[];
    repository: MediaSourceRepository;
    verifyMount?: (root: NativeLibraryRoot) => Promise<MountIdentity | void>;
    openSource?: SecureSourceOpener;
    conversionCache?: ConversionCache;
    conversionClient?: ConversionClient;
    /** Experimental; guarded runtime configuration remains disabled by default. */
    verifiedSnapshots?: VerifiedSnapshotPool;
    /** Explicit trusted injection only; no runtime configuration enables it. */
    verifiedConversion?: Pick<VerifiedConversionClient,'convert'>;
  }) {
    if(options.verifiedConversion&&!options.verifiedSnapshots)throw new Error('Verified conversion requires verified snapshots');
    this.roots = new Map(options.roots.map(root => [root.id, { ...root }]));
    this.opener = options.openSource ?? ((root, relativePath) => openSecureLibrarySource(root, relativePath, { verifyMount: options.verifyMount }));
  }
  async open(mediaId: string, format?: string, signal?:AbortSignal): Promise<OpenedMedia | null> {
    if (!uuidPattern.test(mediaId) || (format !== undefined && format !== 'mp3')) return null;
    const sources = await this.options.repository.resolve(mediaId);
    let selected: { source: MediaSource; original: { handle: FileHandle; size: number; release?:()=>Promise<void> }; extension: string; snapshot?:VerifiedSnapshot } | undefined;
    let snapshotFailed=false;
    for (const source of sources) {
      if (source.availability !== 'ready') continue;
      const root = this.roots.get(source.rootId);
      const parts = safeRelative(source.relativePath);
      if (!root || root.purpose !== 'library' || !parts) continue;
      const extension = normalizedAudioExtension(parts.at(-1)!);
      if (!extension) continue;
      try {
        if(isNativeUnion(root)&&!this.options.verifiedSnapshots)throw new SnapshotUnavailable();
        let original: {handle:FileHandle;size:number;release?:()=>Promise<void>;validate?:()=>Promise<void>} = await this.opener(root, source.relativePath),snapshot:VerifiedSnapshot|undefined;
        if(this.options.verifiedSnapshots){
          try{
            if(!source.contentHash||!contentHashPattern.test(source.contentHash))throw new SnapshotUnavailable();
            snapshot=await this.options.verifiedSnapshots.prepare(original.handle,source.contentHash,signal);
            await original.validate?.();
            await original.handle.close();
            original=snapshot;
          }catch(error){snapshotFailed=true;await snapshot?.release().catch(()=>{});await original.handle.close().catch(()=>{});continue;}
        }
        selected = { source, original, extension,snapshot };
        break;
      } catch { if(isNativeUnion(root))snapshotFailed=true; /* try the next configured, present copy */ }
    }
    if (!selected) {if(snapshotFailed)throw new SnapshotUnavailable();return null;}
    const { source, original, extension,snapshot } = selected;
    if (format !== 'mp3' || extension === '.mp3') {
      return { ...original, mimeType: mediaTypeForExtension(extension), etag: source.contentHash && contentHashPattern.test(source.contentHash) ? `"${source.contentHash}"` : `"${mediaId}"`,verifiedPreparation:!!snapshot };
    }
    // A legacy cache keyed by the catalog hash can contain output produced
    // from a previously replaced file. Verified mode must not reuse it.
    if(this.options.verifiedSnapshots){
      if(!snapshot||!this.options.verifiedConversion){await original.release?.();throw new SnapshotUnavailable();}
      let output:Awaited<ReturnType<VerifiedConversionClient['convert']>>|undefined;
      try{
        output=await this.options.verifiedConversion.convert(snapshot,signal);await snapshot.release();
        if(signal?.aborted)throw new SnapshotUnavailable();
        return {...output,mimeType:'audio/mpeg',etag:`"${output.hash}"`,verifiedPreparation:true,verifiedConversion:true};
      }catch{await output?.release().catch(()=>{});await snapshot.release().catch(()=>{});throw new SnapshotUnavailable();}
    }
    if (!this.options.conversionCache || !this.options.conversionClient || !source.contentHash || !contentHashPattern.test(source.contentHash)) { if(original.release)await original.release();else await original.handle.close(); throw new Error('Media conversion unavailable'); }
    let converted: Awaited<ReturnType<ConversionCache['open']>> = null;
    try {
      signal?.throwIfAborted();
      converted = await this.options.conversionCache.open(source.contentHash);
      if (!converted) {
        await this.options.conversionClient.convert(source.contentHash, original.handle.createReadStream({ autoClose: false }), extension === '.m4b' ? { kind: 'm4b', size: original.size } : undefined, signal);
        signal?.throwIfAborted();
        converted = await this.options.conversionCache.open(source.contentHash);
      }
      signal?.throwIfAborted();
      if (!converted) throw new Error('Conversion cache unavailable');
      return { ...converted, mimeType: 'audio/mpeg', etag: `W/"${source.contentHash}-mp3"` };
    } catch (error) { await converted?.handle.close().catch(()=>{}); if (error instanceof InvalidLegacyConversionCache) throw error; throw new Error('Media conversion unavailable'); }
    finally { if(original.release)await original.release().catch(()=>{});else await original.handle.close().catch(() => {}); }
  }
}

export function parseByteRange(value: string | undefined, size: number): { start: number; end: number } | null | 'unsatisfiable' {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || value.includes(',')) return 'unsatisfiable';
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return 'unsatisfiable';
  if (size < 1) return 'unsatisfiable';
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

export function libraryRootsForMedia(roots: readonly LibraryRoot[]): LibraryRoot[] {
  return roots.filter(root => root.purpose === 'library' && (isNativeUnion(root)?validLibraryRoot(root,{maxUnionBranches:4}):isAbsolute(root.canonicalPath) && isAbsolute(root.mountPath)));
}
