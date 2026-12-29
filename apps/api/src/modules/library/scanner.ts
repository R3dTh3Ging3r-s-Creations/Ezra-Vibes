import {isNativeUnion,validLibraryRoot,type LibraryRoot,type NativeLibraryRoot} from './root-config.js';
export type {LibraryRoot,NativeLibraryRoot} from './root-config.js';
import {NativeUnionSource} from './native-union-source.js';
import type {MountGenerationProbe} from '../uploads/mount-generation.js';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { addAbortListener } from 'node:events';
import { lstat, open, opendir, realpath, readFile, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, extname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Readable } from 'node:stream';
import type { MediaItem, JsonValue } from './media-types.js';
import { verifyLinuxMount, type MountIdentity } from './mount-verifier.js';
import { readMetadata, UnsupportedMedia, InvalidMedia, MetadataLimit, MetadataTimeout, type MetadataReader } from './metadata-reader.js';
import { MetadataParseCache } from './metadata-parse-cache.js';
import type {PersistentMetadataKey} from './persistent-metadata-cache.js';

export interface ObservedSource { relativePath: string; contentHash: string; kind: MediaItem['kind']; title: string; metadata: JsonValue }
export interface VerifiedSourceIdentity { device:string; inode:string; size:string; mtimeNs:string; ctimeNs:string }
type MetadataCheckpoint={parserPolicy:string;read:(key:Pick<ObservedSource,'relativePath'|'contentHash'|'kind'> & {identity:VerifiedSourceIdentity})=>Promise<Awaited<ReturnType<MetadataReader>>|undefined>};
export interface ScanDirectory { branch:string; path:string; device:string; inode:string; ctimeNs:string; mtimeNs:string }
export type VerifyLeafFile=(relativePath:string,handle:FileHandle)=>Promise<void>;
export interface LeafWork {entries:number;files:number;audio:number;eligible:number;rejected:number;skipped:number;unchanged:number}
export interface ScanCheckpoint {
  resumeLeaf?:(dir:ScanDirectory,anchoredPath:string,verifyFile:VerifyLeafFile)=>Promise<LeafWork|undefined>;
  saveLeaf?:(dir:ScanDirectory,work:LeafWork)=>Promise<void>;
  seenDirectory:(directory:ScanDirectory)=>Promise<void>;
  directories:()=>AsyncIterable<ScanDirectory>;
  reuse:(path:string,identity:VerifiedSourceIdentity,rootIdentity:string)=>Promise<boolean>;
  rootIdentity?:(identity:string)=>void;
  tick?:(progress:ScanProgress)=>Promise<void>;
}
export type VerifiedSourceObserver = (source:ObservedSource, identity:VerifiedSourceIdentity) => Promise<void>;
export interface ReconcileReport { created: number; duplicates: number; missing: number; replaced: number }
export interface ScanReport extends ReconcileReport { rootId: string; status: 'completed'; scanned: number; rejected: number; skipped?: number }
export interface ScanIssue {relativePath:string;reason:'unsupported_audio'|'unsupported_wma'|'invalid_audio'|'metadata_limit'|'metadata_timeout'}
/** Counts are observed work, not an estimate of the root's total size. */
export interface ScanProgress { phase: 'scanning' | 'reconciling'; entriesSeen: number; filesChecked?:number; audioProcessed: number; rejected: number; bytesHashed: number; metadataParseAttempts?:number; metadataMemoryHits?:number; metadataPersistentHits?:number; skipped?:number; reconciledSources?: number; totalSources?: number }
export class ScanEntryLimitError extends Error { constructor() { super('Scan entry limit reached'); } }
export class ScanInventoryLimitError extends Error { constructor() { super('Scan inventory storage limit reached'); } }
export interface ScanLimits { maxEntries: number; maxDepth: number; maxFileDurationMs: number; maxInventoryBytes:number }
const inventoryPayloadCap=128*1024*1024;
const inventoryEntryOverhead=512;
export const scanEntryLimit=50_000;
const defaults: ScanLimits = { maxEntries: scanEntryLimit, maxDepth: 32, maxFileDurationMs: 5 * 60_000,maxInventoryBytes:inventoryPayloadCap };
const extensions = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus', '.m4b']);
const excluded = new Set(['quarantine', 'uploads', 'upload', '.quarantine', '.uploads']);
/** Positional reads keep hash and parser on the same verified handle. Destroying
 * a parser stream cannot close/reopen the handle or follow a replacement path.
 */
function readStream(file: FileHandle, size: number, signal: AbortSignal): Readable {
  return Readable.from((async function* () {
    for (let offset = 0; offset < size;) {
      signal.throwIfAborted();
      const buffer = Buffer.alloc(Math.min(64 * 1024, size - offset));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      signal.throwIfAborted();
      if (!bytesRead) throw new Error('Media changed during scan');
      offset += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  })(), { signal, objectMode: false, highWaterMark: 64 * 1024 });
}
/** Release file-scoped timer and cancellation forwarding immediately; a fast
 * scan can finish thousands of files before one nominal deadline expires. */
function fileAbortDeadline(timeoutMs:number,parent?:AbortSignal) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(new DOMException('The operation was aborted due to timeout','TimeoutError')),timeoutMs);
  timer.unref();
  if(parent?.aborted)controller.abort(parent.reason);
  const forwarded=parent&&!parent.aborted?addAbortListener(parent,()=>controller.abort(parent.reason)):undefined;
  return {signal:controller.signal,close(){clearTimeout(timer);forwarded?.[Symbol.dispose]();}};
}
export class Scanner {
  private readonly roots: LibraryRoot[];
  private readonly limits: ScanLimits;
  constructor(private readonly options: { roots: readonly LibraryRoot[]; verifyMount?: (root: NativeLibraryRoot) => Promise<MountIdentity | void>; mountGeneration?:MountGenerationProbe; metadataReader?: MetadataReader; collectAudiobookCredits?:true; previousMetadata?:MetadataCheckpoint; metadataCache?:{parserPolicy:string}; persistentMetadataCache?:{parserPolicy:string;timeoutMs?:number;cache:{get:(key:PersistentMetadataKey)=>Promise<Awaited<ReturnType<MetadataReader>>|undefined>;put:(key:PersistentMetadataKey,value:Awaited<ReturnType<MetadataReader>>)=>Promise<void>}}; publicationExclusion?:{rootId:string;paths:readonly string[]}; limits?: Partial<ScanLimits>; checkpoint?:ScanCheckpoint; signal?:AbortSignal; onVerifiedSource?: VerifiedSourceObserver; onInventoryReady?:(validate:()=>Promise<void>)=>void; persistIssue?: (issue:ScanIssue)=>Promise<void>; reconcileStreamed?: (rootId:string, count:number) => Promise<ReconcileReport>; reconcile: (rootId: string, entries: ObservedSource[], onSource?: (processed:number) => void) => Promise<ReconcileReport> }) {
    this.roots = options.roots.map(root => isNativeUnion(root)?({...root,branches:root.branches.map(branch=>({...branch}))}):({...root}));
    this.limits = { ...defaults, ...options.limits };
    if(this.limits.maxInventoryBytes>inventoryPayloadCap&&!this.options.checkpoint)throw new Error('Invalid scan limit');
    for (const [key, value] of Object.entries(this.limits)) if (!Number.isSafeInteger(value) || value < (key === 'maxDepth' ? 0 : 1)) throw new Error('Invalid scan limit');
  }
  async scanRoot(rootId: string, onProgress?: (progress: ScanProgress) => void, onIssue?: (issue: ScanIssue) => void): Promise<ScanReport> {
    const emitIssue=async(issue:ScanIssue)=>{try{onIssue?.(issue);}catch{/* legacy diagnostics are optional */}await this.options.persistIssue?.(issue);};
    const checkAbort=()=>this.options.signal?.throwIfAborted();checkAbort();
    const root = this.roots.find(candidate => candidate.id === rootId);
    if (!root || root.identityMode!==undefined&&!isNativeUnion(root) || root.purpose !== 'library' || (isNativeUnion(root)?!validLibraryRoot(root,{maxUnionBranches:4}):!isAbsolute(root.canonicalPath)||!isAbsolute(root.mountPath)||!root.expectedFilesystemUuid) || !['track', 'audiobook'].includes(root.kind) || this.roots.filter(candidate => candidate.id === rootId).length !== 1) throw new Error('Unconfigured library root');
    const collectCredits=root.kind==='audiobook'&&this.options.collectAudiobookCredits===true;
    // The shared cache and old checkpoints have no proof of the companion
    // parser. Bypass only on the audiobook root; stock music stays warm.
    const cache=!collectCredits&&this.options.metadataCache?new MetadataParseCache(this.options.metadataCache.parserPolicy):undefined;
    const persistent=collectCredits?undefined:this.options.persistentMetadataCache;
    if(persistent&&(!/^[a-zA-Z0-9._-]{1,128}$/.test(persistent.parserPolicy)||!Number.isSafeInteger(persistent.timeoutMs??250)||(persistent.timeoutMs??250)<1||(persistent.timeoutMs??250)>2000||this.options.metadataCache&&this.options.metadataCache.parserPolicy!==persistent.parserPolicy))throw new Error('Invalid metadata cache policy');
    let persistentEnabled=!!persistent;
    // A legacy checkpoint has no branch generation binding. Union resumes
    // rehash and parse (or use the content-addressed metadata cache) afresh.
    const checkpoint=collectCredits||isNativeUnion(root)?undefined:this.options.previousMetadata;
    let checkpointEnabled=!!checkpoint;
    const cacheTask=async<T>(task:()=>Promise<T>,deadline:number,timeoutMs=persistent?.timeoutMs??250):Promise<T>=>{
      const remaining=Math.min(timeoutMs,deadline-Date.now());if(remaining<=0)throw new Error('Metadata cache timed out');
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{return await Promise.race([Promise.resolve().then(task),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Metadata cache timed out')),remaining);})]);}
      finally{if(timer)clearTimeout(timer);}
    };
    const exclusions=this.options.publicationExclusion;
    if(exclusions&&(exclusions.rootId!==rootId||!Array.isArray(exclusions.paths)||exclusions.paths.length>1000||exclusions.paths.some(path=>typeof path!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:mp3|m4a|aac|flac|wav|ogg|oga|opus|m4b)$/.test(path))))throw new Error('Invalid publication exclusions');
    const excludedPublications=new Set(exclusions?.paths??[]);if(exclusions&&excludedPublications.size!==exclusions.paths.length)throw new Error('Invalid publication exclusions');
    if(!isNativeUnion(root)){
    const withinMount = relative(resolve(root.mountPath), resolve(root.canonicalPath));
    if (withinMount === '..' || withinMount.startsWith('..' + sep) || isAbsolute(withinMount) || resolve(root.canonicalPath).split(/[\\/]/).some(part => excluded.has(part.toLowerCase()))) throw new Error('Unapproved library root');
    }else if(exclusions)throw new Error('Union roots cannot be publication targets');
    let inspected = 0, filesChecked=0, rejected = 0, skipped = 0, bytesHashed = 0, audioProcessed = 0;
    let metadataParseAttempts=0,metadataMemoryHits=0,metadataPersistentHits=0;
    let phase: ScanProgress['phase'] = 'scanning', reconciledSources = 0, totalSources = 0;
    const progress = () => {
      // An observer is optional diagnostics, not part of scan admission or reconciliation.
      try { onProgress?.({ phase, entriesSeen: inspected, filesChecked, audioProcessed, rejected, skipped, bytesHashed, metadataParseAttempts, metadataMemoryHits, metadataPersistentHits, ...(phase==='reconciling'?{reconciledSources,totalSources}:{}) }); } catch { /* preserve scanning behavior */ }
    };
    progress();
    const verify = async (handle?: FileHandle) => {
      checkAbort();
      if(isNativeUnion(root))throw new Error('Native verification requires a native root');
      const identity = await (this.options.verifyMount ?? verifyLinuxMount)(root);
      checkAbort();
      if (identity && handle && process.platform === 'linux') {
        const info = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
        if (info.match(/^mnt_id:\s*(\d+)$/m)?.[1] !== identity.mountId) throw new Error('Mount identity changed');
      }
    };
    if(!isNativeUnion(root)){
      await verify(); // Must precede any access to the configured media path.
      if (await realpath(root.canonicalPath) !== root.canonicalPath || (await lstat(root.canonicalPath)).isSymbolicLink()) throw new Error('Noncanonical library root');
    }
    const entries: ObservedSource[] = [];
    if((this.options.reconcileStreamed||checkpoint)&&!this.options.onVerifiedSource)throw new Error('Missing verified source observer');
    let inventoryBytes=0;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const checkpointStore=this.options.checkpoint;
    let rootIdentity='';
    let unchanged=0,eligible=0;
    const leafState=():LeafWork=>({entries:inspected,files:filesChecked,audio:audioProcessed,eligible,rejected,skipped,unchanged});
    const resumeLeaf=async(dir:ScanDirectory,anchoredPath:string,verifyFile:VerifyLeafFile)=>{
      const work=await checkpointStore?.resumeLeaf?.(dir,anchoredPath,verifyFile);
      if(!work)return false;
      inspected+=work.entries;filesChecked+=work.files;audioProcessed+=work.audio;eligible+=work.eligible;rejected+=work.rejected;skipped+=work.skipped;unchanged+=work.unchanged;
      if(inspected>this.limits.maxEntries)throw new ScanEntryLimitError();
      progress();return true;
    };
    const saveLeaf=async(dir:ScanDirectory,before:LeafWork)=>{
      const work=leafState();
      for(const key of Object.keys(work) as (keyof LeafWork)[])work[key]-=before[key];
      if(work.audio===work.eligible)await checkpointStore?.saveLeaf?.(dir,work);
    };
    const union=isNativeUnion(root)?await NativeUnionSource.open(root,{verifyMount:this.options.verifyMount,mountGeneration:this.options.mountGeneration,
      ...(checkpointStore?{journal:checkpointStore,leafState,resumeLeaf,saveLeaf,onIdentity:(identity:string)=>{rootIdentity=identity;checkpointStore.rootIdentity?.(identity);}}:{})}):undefined;
    const rootHandle = isNativeUnion(root)?undefined:await open(root.canonicalPath, flags | (process.platform === 'linux' ? constants.O_DIRECTORY : 0));
    try {
      const rootStat = await rootHandle?.stat();
      if(rootHandle){await verify(rootHandle);if(!rootStat?.isDirectory())throw new Error('Invalid library root');}
      if(rootHandle && !isNativeUnion(root) && checkpointStore){
        const identity=await (this.options.verifyMount??verifyLinuxMount)(root);
        const stat=await rootHandle.stat({bigint:true});
        rootIdentity=JSON.stringify([root,identity?.mountId, String(stat.dev),String(stat.ino)]);
        checkpointStore.rootIdentity?.(rootIdentity);
      }
      const pathFor = (handle: FileHandle, fallback: string) => process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : fallback;
      const processFile=async(entry:{name:string},childPath:string,childParts:string[],rootDevice:number,verify:(handle?:FileHandle)=>Promise<void>)=>{
            filesChecked++;progress();
            const extension = extname(entry.name).toLowerCase();
            if (!extensions.has(extension)) {
              rejected++; progress();
              if (extension === '.wma') {
                await emitIssue({relativePath:childParts.join('/'),reason:'unsupported_wma'});
              }
              return;
            }
            eligible++;
            await verify();
            const file = await open(childPath, flags);
            let abortDeadline:ReturnType<typeof fileAbortDeadline>|undefined;
            try {
              const before = await file.stat();
              // The optional staging sink records identity for later inspection;
              // it does not establish that these bytes remain reusable.
              const pinned = this.options.onVerifiedSource ? await file.stat({bigint:true}) : undefined;
              if (pinned && (Number(pinned.size) !== before.size || Number(pinned.dev) !== before.dev || Number(pinned.ino) !== before.ino)) throw new Error('Media changed during scan');
              await verify(file);
              if (!before.isFile() || before.dev !== rootDevice) throw new Error('Unexpected media source');
              const deadline = Date.now() + this.limits.maxFileDurationMs;
              abortDeadline=fileAbortDeadline(this.limits.maxFileDurationMs,this.options.signal);
              const signal=abortDeadline.signal;
              const pinnedIdentity=pinned?{device:String(pinned.dev),inode:String(pinned.ino),size:String(pinned.size),mtimeNs:String(pinned.mtimeNs),ctimeNs:String(pinned.ctimeNs)}:undefined;
              if(checkpointStore&&pinnedIdentity&&pinned){
                if(await checkpointStore.reuse(childParts.join('/'),pinnedIdentity,rootIdentity)){
                  const named=await lstat(childPath,{bigint:true});
                  if(!named.isFile()||named.dev!==pinned.dev||named.ino!==pinned.ino||named.size!==pinned.size||named.ctimeNs!==pinned.ctimeNs||named.mtimeNs!==pinned.mtimeNs)
                    throw Error('Media changed during scan');
                  await verify(file);checkAbort();audioProcessed++;unchanged++;progress();return;
                }
              }
              const hash = createHash('sha256');
              const content = readStream(file, before.size, signal);
              let bytesRead = 0, bytesReported = 0;
              try {
                for await (const chunk of content) {
                  if (Date.now() > deadline) throw new Error('Media processing time limit reached');
                  hash.update(chunk); bytesRead += chunk.length; bytesHashed += chunk.length;
                  if (bytesRead - bytesReported >= 1024 * 1024) { bytesReported = bytesRead; progress(); }
                }
              } finally { content.destroy(); progress(); }
              if (bytesRead !== before.size) throw new Error('Media changed during scan');
              const contentHash=hash.digest('hex'),kind=extname(entry.name).toLowerCase() === '.m4b' ? 'audiobook' as const : root.kind;
              const persistentKey=persistent?{contentHash,kind,parserPolicy:persistent.parserPolicy}:undefined;
              let cached;
              try { cached=cache?.get(contentHash,kind); } catch { /* Cache failure falls back to parsing. */ }
              const memoryHit=cached!==undefined;
              if(!cached&&persistentEnabled&&persistent&&persistentKey){
                try{
                  const candidate=await cacheTask(()=>persistent.cache.get(persistentKey),deadline);
                  if(candidate!==undefined){const validator=new MetadataParseCache(persistent.parserPolicy);validator.put(contentHash,kind,candidate);cached=validator.get(contentHash,kind);if(!cached)persistentEnabled=false;}
                }catch{persistentEnabled=false;}
              }
              // Do not reuse old parser data for an open inode no longer at
              // the discovered path, even if its bytes are still readable.
              const verifyCheckpointPath=checkpoint&&pinned?async()=>{
                const current=await lstat(childPath,{bigint:true}).catch(()=>null);
                if(!current||!current.isFile()||current.dev!==pinned.dev||current.ino!==pinned.ino||current.size!==pinned.size||current.mtimeNs!==pinned.mtimeNs||current.ctimeNs!==pinned.ctimeNs)
                  throw new Error('Media changed during scan');
                await verify(file);
              }:undefined;
              let previous;
              if(!cached&&checkpointEnabled&&checkpoint&&pinnedIdentity&&verifyCheckpointPath){
                await verifyCheckpointPath();
                try{
                  const candidate=await cacheTask(()=>checkpoint.read({relativePath:childParts.join('/'),contentHash,kind,identity:pinnedIdentity}),deadline,250);
                  if(candidate){const validator=new MetadataParseCache(checkpoint.parserPolicy);validator.put(contentHash,kind,candidate);previous=validator.get(contentHash,kind);}
                }catch{checkpointEnabled=false;}
                await verifyCheckpointPath();
              }
              checkAbort();if(signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
              let tags;
              try {
                if(previous)tags=previous;
                else if(cached){
                  if(memoryHit)metadataMemoryHits++;else metadataPersistentHits++;
                  tags=cached;
                }else{
                  metadataParseAttempts++;
                  progress();
                  tags=await (this.options.metadataReader ?? readMetadata)(file,before.size,deadline-Date.now(),{signal:this.options.signal,...(collectCredits?{audiobookCredits:true as const}:{})});
                }
              }
              catch (error) {
                checkAbort();
                if (error instanceof MetadataTimeout) {
                  await emitIssue({relativePath:childParts.join('/'),reason:'metadata_timeout'});
                  throw error;
                }
                if (!(error instanceof UnsupportedMedia) && !(error instanceof InvalidMedia) && !(error instanceof MetadataLimit)) throw error;
                if (signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
                const after = await file.stat();
                if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Media changed during scan');
                await verify(file);
                skipped++; if (error instanceof UnsupportedMedia) rejected++; progress();
                await emitIssue({relativePath:childParts.join('/'),reason:error instanceof UnsupportedMedia?'unsupported_audio':error instanceof MetadataLimit?'metadata_limit':'invalid_audio'});
                return;
              }
              checkAbort();if (signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
              const after = await file.stat();
              if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Media changed during scan');
              await verify(file);
              const observed = { relativePath: childParts.join('/'), contentHash, kind, ...tags };
              // Bound retained inventory separately from visited entries and
              // file bytes streamed. The size is logical payload plus fixed
              // headroom, not a process RSS or reconciliation-memory bound.
              const observedBytes=Buffer.byteLength(JSON.stringify(observed),'utf8')+inventoryEntryOverhead;
              if(observedBytes>this.limits.maxInventoryBytes-inventoryBytes)throw new ScanInventoryLimitError();
              inventoryBytes+=observedBytes;
              // Capture only fresh, complete parser output; callbacks cannot
              // change the independently stored cache value afterward.
              let parsedForCache;
              if(!cached&&!previous&&persistentEnabled&&persistent&&persistentKey){try{const validator=new MetadataParseCache(persistent.parserPolicy);validator.put(contentHash,kind,tags);parsedForCache=validator.get(contentHash,kind);}catch{persistentEnabled=false;}}
              if (pinned && pinnedIdentity && this.options.onVerifiedSource) {
                const unchanged = async () => {
                  const current = await file.stat({bigint:true});
                  if (current.dev !== pinned.dev || current.ino !== pinned.ino || current.size !== pinned.size || current.mtimeNs !== pinned.mtimeNs || current.ctimeNs !== pinned.ctimeNs) throw new Error('Media changed during scan');
                  await verify(file);
                };
                await unchanged();
                if(previous)await verifyCheckpointPath?.();
                await this.options.onVerifiedSource(observed,pinnedIdentity);
                checkAbort();
                if (signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
                await unchanged();
                if(previous)await verifyCheckpointPath?.();
                if (signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
              }
              if(parsedForCache&&persistentEnabled&&persistent&&persistentKey){
                try{await cacheTask(()=>persistent.cache.put(persistentKey,parsedForCache),deadline);}catch{persistentEnabled=false;}
                checkAbort();if(signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
                const afterCache=await file.stat();if(before.size!==afterCache.size||before.mtimeMs!==afterCache.mtimeMs||before.ctimeMs!==afterCache.ctimeMs)throw new Error('Media changed during scan');
                await verify(file);checkAbort();if(signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
              }
              try { if(!previous)cache?.put(contentHash,kind,tags); } catch { /* Cache failure does not alter scanning. */ }
              checkAbort();if(signal.aborted || Date.now() > deadline) throw new Error('Media processing time limit reached');
              if(!this.options.reconcileStreamed)entries.push(observed);
              audioProcessed++;progress();
            } finally { abortDeadline?.close(); await file.close(); }
      };
      const visit = async (directory: FileHandle, fallback: string, parts: string[], depth: number): Promise<void> => {
        await verify(directory);
        const pinnedDir=checkpointStore?await directory.stat({bigint:true}):undefined;
        const dir=pinnedDir?{branch:rootId,path:parts.join('/'),device:String(pinnedDir.dev),inode:String(pinnedDir.ino),ctimeNs:String(pinnedDir.ctimeNs),mtimeNs:String(pinnedDir.mtimeNs)}:undefined;
        if(dir){if(await resumeLeaf(dir,pathFor(directory,fallback),(_path,handle)=>verify(handle)))return;await checkpointStore!.seenDirectory(dir);}
        const beforeLeaf=leafState();
        let leaf=true;
        const iterator = await opendir(pathFor(directory, fallback));
        for await (const entry of iterator) {
          checkAbort();
          inspected++;progress();
          if (inspected > this.limits.maxEntries) throw new ScanEntryLimitError();
          if(parts.length===0&&excludedPublications.has(entry.name)){if(!entry.isFile()||entry.isSymbolicLink())throw new Error('Invalid reserved publication path');continue;}
          if (excluded.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
          const childPath = join(pathFor(directory, fallback), entry.name);
          const childParts = [...parts, entry.name];
          if (entry.isDirectory()) {
            leaf=false;
            if (depth >= this.limits.maxDepth) throw new Error('Scan depth limit reached');
            await verify();
            const child = await open(childPath, flags | (process.platform === 'linux' ? constants.O_DIRECTORY : 0));
            try {
              const stat = await child.stat();
              await verify(child);
              if (!stat.isDirectory() || stat.dev !== rootStat!.dev) throw new Error('Unexpected nested filesystem');
              await visit(child, join(fallback, entry.name), childParts, depth + 1);
            } finally { await child.close(); }
          } else if (entry.isFile()) {
            await processFile(entry,childPath,childParts,rootStat!.dev,verify);
          }
          if(checkpointStore?.tick && inspected%100===0)await checkpointStore.tick({phase,entriesSeen:inspected,audioProcessed,rejected,skipped,bytesHashed});
          await setImmediate();
        }
        if(dir&&leaf){
          const after=await directory.stat({bigint:true});
          if(after.ctimeNs!==pinnedDir!.ctimeNs||after.mtimeNs!==pinnedDir!.mtimeNs)throw Error('Library directory changed during scan');
          await saveLeaf(dir,beforeLeaf);
        }
      };
      if(union){
        for await(const entry of union.walk(()=>{checkAbort();inspected++;progress();if(inspected>this.limits.maxEntries)throw new ScanEntryLimitError();},this.limits.maxDepth,name=>excluded.has(name.toLowerCase()))){
          await processFile(entry,entry.path,entry.parts,entry.device,async(handle)=>{checkAbort();if(handle)await union.verifyFile(entry.parts,handle);else await union.validateRoots();checkAbort();});
          if(checkpointStore?.tick && inspected%100===0)await checkpointStore.tick({phase,entriesSeen:inspected,audioProcessed,rejected,skipped,bytesHashed});
          await setImmediate();
        }
        await union.validateInventory();
      }else if(rootHandle&&!isNativeUnion(root)){await visit(rootHandle,root.canonicalPath,[],0);await verify(rootHandle);}

      if(checkpointStore && rootHandle && !isNativeUnion(root)){
        for await(const dir of checkpointStore.directories()){
          checkAbort();
          const path=join(root.canonicalPath,dir.path);
          const named=await lstat(path,{bigint:true});
          if(!named.isDirectory()||String(named.dev)!==dir.device||String(named.ino)!==dir.inode||String(named.ctimeNs)!==dir.ctimeNs||String(named.mtimeNs)!==dir.mtimeNs||await realpath(path)!==path)throw Error('Library directory changed during scan');
        }
        await verify(rootHandle);
      }
      checkAbort();
      // An incomplete/failed scan never changes any catalog/source state.
      phase = 'reconciling';totalSources=audioProcessed;progress();
      if(union){await union.validateInventory();this.options.onInventoryReady?.(()=>union.validateInventory());}
      const result = this.options.reconcileStreamed?await this.options.reconcileStreamed(root.id,totalSources):await this.options.reconcile(root.id, entries, processed => {
        if (!Number.isSafeInteger(processed) || processed < reconciledSources || processed > totalSources) return;
        reconciledSources=processed;progress();
      });
      if(union)await union.validateInventory();
      return { rootId, status: 'completed', scanned: totalSources, rejected, skipped, ...result };
    } finally { await rootHandle?.close(); await union?.close(); }
  }
}
