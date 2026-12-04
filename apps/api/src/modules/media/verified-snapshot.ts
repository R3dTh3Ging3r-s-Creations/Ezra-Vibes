import {constants,type Stats} from 'node:fs';
import {chmod,lstat,mkdir,mkdtemp,open,readdir,realpath,rm,rmdir,type FileHandle} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isAbsolute,join,resolve} from 'node:path';
import {performance} from 'node:perf_hooks';

/** Experimental only: no production configuration or route wires this pool. */
export class SnapshotUnavailable extends Error {constructor(){super('Verified media temporarily unavailable');}}
type Options={directory:string;maxFileBytes:number;maxTotalBytes:number;maxConcurrent:number;timeoutMs:number};
export type VerifiedSnapshot={handle:FileHandle;size:number;release:()=>Promise<void>};
const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
const issuedSnapshots=new WeakMap<VerifiedSnapshot,{hash:string;size:number}>();
/** Process-local provenance marker, not a boundary against code executing in
 * this process. A concurrent release may still interrupt a reader. */
export function verifiedSnapshotIdentity(snapshot:VerifiedSnapshot):{hash:string;size:number}|undefined{
 const identity=issuedSnapshots.get(snapshot);return identity?{...identity}:undefined;
}

/** The caller must pass a mount-verified, securely opened source. Source files
 * are never written. Limits apply per pool/process; callers must use a private,
 * operator-owned directory and account for leftovers after a process crash. */
export class VerifiedSnapshotPool {
 private active=0;private bytes=0;private closed=false;
 private exclusiveLock:string|undefined;private closePromise:Promise<void>|undefined;
 private readonly pending=new Set<Promise<VerifiedSnapshot>>();
 private readonly leases=new Set<()=>Promise<void>>();
 constructor(private readonly options:Options){
  if(!isAbsolute(options.directory)||![options.maxFileBytes,options.maxTotalBytes,options.maxConcurrent,options.timeoutMs].every(n=>Number.isSafeInteger(n)&&n>0)||options.maxFileBytes>options.maxTotalBytes)throw new SnapshotUnavailable();
 }
 /** The directory must be dedicated to cooperating exclusive pools. A stale
  * lock or any other entry is left for an operator to inspect and remove. */
 static async openExclusive(options:Options):Promise<VerifiedSnapshotPool>{
  const pool=new VerifiedSnapshotPool(options),base=resolve(options.directory),lock=join(base,'.ezra-snapshot-lock');
  let acquired=false;
  try{
   const stat=await lstat(base);
   if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(base)!==base||process.platform==='linux'&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw new SnapshotUnavailable();
   await mkdir(lock,{mode:0o700});acquired=true;
   const entries=await readdir(base);
   if(entries.length!==1||entries[0]!=='.ezra-snapshot-lock')throw new SnapshotUnavailable();
   pool.exclusiveLock=lock;return pool;
  }catch{
   if(acquired)await rmdir(lock).catch(()=>{});
   throw new SnapshotUnavailable();
  }
 }
 prepare(source:FileHandle,expectedHash:string,signal?:AbortSignal):Promise<VerifiedSnapshot>{
  if(this.closed||signal?.aborted||this.active>=this.options.maxConcurrent||!/^[a-f0-9]{64}$/.test(expectedHash))return Promise.reject(new SnapshotUnavailable());
  this.active++;
  const task=this.build(source,expectedHash,signal);this.pending.add(task);
  void task.then(()=>this.pending.delete(task),()=>this.pending.delete(task));return task;
 }
 private async build(source:FileHandle,expectedHash:string,signal?:AbortSignal):Promise<VerifiedSnapshot>{
  let dir:string|undefined,writer:FileHandle|undefined,reader:FileHandle|undefined,reserved=0,transferred=false,cleanupFailed=false;
  const end=performance.now()+this.options.timeoutMs;
  const check=()=>{if(this.closed||signal?.aborted||performance.now()>end)throw new SnapshotUnavailable();};
  try{
   check();const before=await source.stat();check();
   if(!before.isFile()||!Number.isSafeInteger(before.size)||before.size<1||before.size>this.options.maxFileBytes||this.bytes+before.size>this.options.maxTotalBytes)throw new SnapshotUnavailable();
   reserved=before.size;this.bytes+=reserved;
   const base=resolve(this.options.directory),stat=await lstat(base);
   if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(base)!==base||process.platform==='linux'&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw new SnapshotUnavailable();
   check();dir=await mkdtemp(join(base,'ezra-snapshot-'));await chmod(dir,0o700);check();
   const path=join(dir,'content');writer=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|(constants.O_NOFOLLOW??0),0o600);
   const buffer=Buffer.alloc(128*1024);let offset=0;
   while(offset<reserved){check();const read=await source.read(buffer,0,Math.min(buffer.length,reserved-offset),offset);check();if(!read.bytesRead)throw new SnapshotUnavailable();
    for(let written=0;written<read.bytesRead;){const result=await writer.write(buffer,written,read.bytesRead-written,offset+written);check();if(!result.bytesWritten)throw new SnapshotUnavailable();written+=result.bytesWritten;}offset+=read.bytesRead;
   }
   const after=await source.stat();check();if(!same(before,after))throw new SnapshotUnavailable();
   const digest=createHash('sha256');offset=0;
   while(offset<reserved){check();const read=await writer.read(buffer,0,Math.min(buffer.length,reserved-offset),offset);check();if(!read.bytesRead)throw new SnapshotUnavailable();digest.update(buffer.subarray(0,read.bytesRead));offset+=read.bytesRead;}
   if(digest.digest('hex')!==expectedHash)throw new SnapshotUnavailable();
   await chmod(path,0o400);reader=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
   const written=await writer.stat(),opened=await reader.stat();check();if(!same(written,opened)||opened.size!==reserved)throw new SnapshotUnavailable();
   await writer.close();writer=undefined;
   const held=reader,folder=dir,size=reserved;reader=undefined;dir=undefined;transferred=true;
   let releasePromise:Promise<void>|undefined,handleClosed=false;
   const snapshot:VerifiedSnapshot={handle:held,size,release:()=>release()};
   const release=()=>{issuedSnapshots.delete(snapshot);return releasePromise??=(async()=>{if(!handleClosed){await held.close();handleClosed=true;}await rm(folder,{recursive:true,force:true});this.bytes-=size;this.active--;this.leases.delete(release);})().catch(error=>{releasePromise=undefined;throw error;});};
   issuedSnapshots.set(snapshot,{hash:expectedHash,size});this.leases.add(release);return snapshot;
  }catch{throw new SnapshotUnavailable();}
  finally{
   await writer?.close().catch(()=>{});await reader?.close().catch(()=>{});
   if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{this.closed=true;cleanupFailed=true;});
   if(!transferred){if(!cleanupFailed)this.bytes-=reserved;this.active--;}
  }
 }
 close():Promise<void>{
  if(this.closePromise)return this.closePromise;
  this.closed=true;
  this.closePromise=(async()=>{
   await Promise.allSettled([...this.pending]);
   const results=await Promise.allSettled([...this.leases].map(release=>release()));
   if(results.some(result=>result.status==='rejected'))throw new SnapshotUnavailable();
   if(this.exclusiveLock){
    const entries=await readdir(resolve(this.options.directory));
    if(entries.length!==1||entries[0]!=='.ezra-snapshot-lock')throw new SnapshotUnavailable();
    await rmdir(this.exclusiveLock);this.exclusiveLock=undefined;
   }
  })().catch(()=>{this.closePromise=undefined;throw new SnapshotUnavailable();});
  return this.closePromise;
 }
}
