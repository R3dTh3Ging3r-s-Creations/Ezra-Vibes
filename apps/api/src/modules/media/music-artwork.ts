import { Worker } from 'node:worker_threads';
import type { FileHandle } from 'node:fs/promises';
import type { Pool } from 'pg';
import type { LibraryRoot } from '../library/scanner.js';
import { openSecureLibrarySource, type MediaSource, type MediaSourceRepository, type SecureSourceOpener } from './media-delivery.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safePath = (path: string) => !!path && !path.startsWith('/') && !path.includes('\\') && !path.includes('\0') && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes(':'));

export class PostgresMusicArtworkRepository implements MediaSourceRepository {
  constructor(private readonly database: Pool, private readonly rootIds: readonly string[]) {}
  async resolve(mediaId: string): Promise<MediaSource[]> {
    if (!this.rootIds.length) return [];
    return (await this.database.query<MediaSource>(`SELECT m.id,m.kind,m.title,m.metadata,m.availability,
      m.content_sha256 AS "contentHash",s.root_id AS "rootId",s.relative_path AS "relativePath"
      FROM media_items m JOIN source_files s ON s.media_item_id=m.id
      WHERE m.id=$1 AND m.kind='track' AND m.availability='ready' AND s.present=true AND s.root_id=ANY($2::text[])
      ORDER BY s.root_id,s.relative_path LIMIT 8`, [mediaId, this.rootIds])).rows;
  }
}
export function scannedArtworkHash(reference: unknown): string | null {
  return typeof reference === "string" ? /^embedded-sha256:([a-f0-9]{64})$/.exec(reference)?.[1] ?? null : null;
}
function artworkHash(source: MediaSource): string | null {
  const metadata = source.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const artwork = metadata.artwork;
  if (!Array.isArray(artwork)) return null;
  const first = artwork[0];
  if (!first || typeof first !== 'object' || Array.isArray(first) || typeof first.reference !== 'string') return null;
  return scannedArtworkHash(first.reference);
}
async function extract(handle: FileHandle, size: number, expectedHash: string, expectedContentHash: string): Promise<Buffer | null> {
  const worker = new Worker(new URL('./music-artwork-worker.mjs', import.meta.url), { workerData: { fd: handle.fd, size, expectedHash, expectedContentHash }, resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 }, execArgv: [], stdout: true, stderr: true });
  worker.stdout?.resume(); worker.stderr?.resume();
  return new Promise(resolve => {
    let done = false;
    const finish = (bytes: Buffer | null) => {
      if (done) return; done = true; clearTimeout(timer);
      void worker.terminate().then(() => resolve(bytes), () => resolve(null));
    };
    const timer = setTimeout(() => finish(null), 5000);
    worker.once('message', (result: { bytes?: Uint8Array }) => finish(result.bytes ? Buffer.from(result.bytes) : null));
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
  });
}

// The caller must obtain the path from its authenticated, catalog-scoped
// lookup and revalidate that exact association before returning these bytes.
export async function readVerifiedEmbeddedArtwork(
  root: LibraryRoot, path: string, artworkHash: string, contentHash: string,
  opener: SecureSourceOpener, stillMapped: () => Promise<boolean>,
): Promise<{ bytes: Buffer; mime: 'image/png' } | null> {
  if (!safePath(path) || !/^[a-f0-9]{64}$/.test(artworkHash) || !/^[a-f0-9]{64}$/.test(contentHash)) return null;
  let handle: FileHandle | undefined;
  try {
    const opened = await opener(root, path); handle = opened.handle;
    if (!Number.isSafeInteger(opened.size) || opened.size < 1 || opened.size > 32 * 1024 * 1024) return null;
    const before = await handle.stat();
    if (!before.isFile() || before.size !== opened.size) return null;
    const bytes = await extract(handle, opened.size, artworkHash, contentHash);
    const after = await handle.stat();
    if (!bytes || !after.isFile() || before.size !== after.size || before.dev !== after.dev ||
      before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return null;
    await opened.validate?.();
    return await stillMapped() ? { bytes, mime: 'image/png' } : null;
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

/** Reads only scanned, explicitly referenced embedded music artwork. */
export class MusicArtworkService {
  private readonly roots: Map<string, LibraryRoot>;
  private readonly opener: SecureSourceOpener;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly inflight = new Map<string, Promise<{ bytes: Buffer; mime: 'image/png' } | null>>();
  constructor(private readonly options: { roots: readonly LibraryRoot[]; repository: MediaSourceRepository; openSource?: SecureSourceOpener }) {
    this.roots = new Map(options.roots.filter(root => root.kind === 'track' && root.purpose === 'library').map(root => [root.id, { ...root }]));
    this.opener = options.openSource ?? openSecureLibrarySource;
  }
  get(id: string): Promise<{ bytes: Buffer; mime: 'image/png' } | null> {
    if (!uuid.test(id)) return Promise.resolve(null);
    const track=id.toLowerCase();
    return this.coalesce('track:'+track,()=>this.read(track));
  }
  getForAlbum(album: string, track: string, read:()=>Promise<{bytes:Buffer;mime:'image/png'}|null>) {
    if(!uuid.test(album)||!uuid.test(track))return Promise.resolve(null);
    return this.coalesce('album:'+album.toLowerCase()+':'+track.toLowerCase(),read);
  }
  private coalesce(key:string,read:()=>Promise<{bytes:Buffer;mime:'image/png'}|null>) {
    const existing=this.inflight.get(key);
    if(existing)return existing;
    const request=this.admit(read).finally(()=>{if(this.inflight.get(key)===request)this.inflight.delete(key);});
    this.inflight.set(key,request);
    return request;
  }
  private async admit(read:()=>Promise<{bytes:Buffer;mime:'image/png'}|null>) {
    if (this.active >= 4) {
      if (this.waiting.length >= 48) return null;
      const admitted = await new Promise<boolean>(resolve => {
        const enter = () => { clearTimeout(timer); resolve(true); };
        const timer = setTimeout(() => { const index = this.waiting.indexOf(enter); if (index >= 0) this.waiting.splice(index, 1); resolve(false); }, 8000);
        this.waiting.push(enter);
      });
      if (!admitted) return null;
    } else this.active++;
    // A stalled filesystem call cannot be safely cancelled. Return a timely
    // placeholder but retain its slot until the underlying operation exits.
    const task = Promise.resolve().then(read).finally(() => { const next = this.waiting.shift(); if (next) next(); else this.active--; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([task, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 12000); })]); }
    finally { if (timer) clearTimeout(timer); }
  }
  private async read(id: string): Promise<{ bytes: Buffer; mime: 'image/png' } | null> {
    const sources = await this.options.repository.resolve(id);
    let attempts = 0;
    for (const source of sources.slice(0, 8)) {
      const root = this.roots.get(source.rootId), hash = artworkHash(source);
      if (!root || !hash || !source.contentHash || !/^[a-f0-9]{64}$/.test(source.contentHash) || source.kind !== 'track' || source.availability !== 'ready' || !safePath(source.relativePath)) continue;
      if (++attempts > 2) break;
      const bytes = await readVerifiedEmbeddedArtwork(root, source.relativePath, hash, source.contentHash, this.opener, async () => {
        const latest = await this.options.repository.resolve(id);
        return latest.some(item => item.kind === 'track' && item.availability === 'ready' && item.rootId === source.rootId && item.relativePath === source.relativePath && item.contentHash === source.contentHash && artworkHash(item) === hash);
      });
      if (bytes) return bytes;
    }
    return null;
  }
}
