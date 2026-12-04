import {maxGroupedBookBytes,maxGroupedChapterBytes,planBookDownloadGroups} from './book-download-groups.js';
import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,open,readdir,realpath,rename,rm,statfs,writeFile,type FileHandle} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {Writable,type Readable} from 'node:stream';
import type {Pool,PoolClient} from 'pg';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource,type MediaSourceRepository,type SecureSourceOpener} from '../media/media-delivery.js';
import type {VerifiedSnapshot,VerifiedSnapshotPool} from '../media/verified-snapshot.js';
import {chapterWorkerMaxBytes,offlineSnapshotBytes,type RenderOfflineChapter,type RenderOfflineChapterGroup} from './chapter-worker-client.js';
import type {BookPart,EmbeddedBook,EmbeddedBookCatalog,EmbeddedPart} from './embedded-book-catalog.js';

const MiB=1024**2,maxBook=maxGroupedBookBytes,maxChunk=4*MiB,maxReady=8,maxPending=6;
const identifier=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const jobLock=1769170290,admissionLock=1769170291;
type Chunk={size:number;sha256:string};
export type PreparedPart={id:string;chunks:Chunk[]};
export type PreparedBook={revision:string;parts:PreparedPart[];claimId:string};
export type PreparationStatus={status:'preparing'|'ready'|'unavailable';reason?:'source'|'limit'|'retry';groups?:Array<{id:string;chapters:number;bytes:number}>};
type Row={state:'queued'|'running'|'ready'|'failed';claim_id:string;fresh:boolean;failure_reason?:'source'|'limit'|'retry'};
type Options={db:Pool;catalog:EmbeddedBookCatalog;directory:string;roots:readonly LibraryRoot[];repository:MediaSourceRepository;snapshots:VerifiedSnapshotPool;render:RenderOfflineChapter;renderGroup?:RenderOfflineChapterGroup;groupThresholdBytes?:number;openSource?:SecureSourceOpener};
class LimitExceeded extends Error{}

export class EmbeddedBookPreparation {
 private active?:Promise<void>;
 private readonly stopping=new AbortController();
 private readonly roots:Map<string,LibraryRoot>;
 constructor(private readonly opts:Options){
  this.roots=new Map(opts.roots.map(root=>[root.id,root]));
 }
 private async root(){
  const base=this.opts.directory,info=await lstat(base);
  if(resolve(base)!==base||!info.isDirectory()||info.isSymbolicLink()||await realpath(base)!==base||
   (info.mode&0o077)!==0||info.uid!==process.getuid?.())throw Error('Offline preparation storage unavailable');
  return base;
 }
 private async folder(claimId:string){
  if(!identifier.test(claimId))throw Error('Invalid preparation');
  return join(await this.root(),claimId);
 }
 private async row(book:EmbeddedBook){
  return (await this.opts.db.query<Row>(`SELECT state,claim_id,failure_reason,
   updated_at>clock_timestamp()-CASE WHEN state='ready' THEN interval '24 hours' ELSE interval '1 minute' END AS fresh
   FROM offline_book_preparation WHERE book_id=$1 AND revision=$2`,[book.bookId,book.revision])).rows[0];
 }
 async status(bookId:string,owner?:string):Promise<PreparationStatus>{
  const book=await this.opts.catalog.get(bookId);
  if(!book)return {status:'unavailable',reason:'source'};
  const row=await this.row(book);
  if(row?.state==='ready'&&row.fresh){try{const prepared=await this.ready(bookId);if(prepared){
    const groups=this.groupsFor(bookId,prepared);
    return {status:'ready',...(groups?{groups:groups.map(group=>({id:group.id,chapters:group.parts.length,bytes:group.bytes}))}:{})};
   }}catch{return {status:'unavailable',reason:'retry'};}return {status:'unavailable',reason:'retry'};}
  if(row?.state==='failed'&&row.fresh)return {status:'unavailable',reason:row.failure_reason??'retry'};
  if(row?.state!=='queued'&&row?.state!=='running'&&!(await this.enqueue(book,owner)))
   return {status:'unavailable',reason:'limit'};
  this.kick();
  return {status:'preparing'};
 }
 kick(){
  if(this.active||this.stopping.signal.aborted)return;
  const task=this.prepareNext().catch(()=>false);
  this.active=task.then(retry=>{this.active=undefined;if(retry)this.kick();});
 }
 private async enqueue(book:EmbeddedBook,owner?:string){
  const c=await this.opts.db.connect();
  try{
   await c.query('BEGIN');
   await c.query('SELECT pg_advisory_xact_lock($1)',[admissionLock]);
   const existing=(await c.query<{state:string}>(`SELECT state FROM offline_book_preparation
     WHERE book_id=$1 AND revision=$2 AND state IN ('queued','running')`,
     [book.bookId,book.revision])).rows[0];
   if(existing){await c.query('COMMIT');return true;}
   const rows=(await c.query<{n:number;owned:number}>(`SELECT count(*)::integer AS n,
     count(*) FILTER (WHERE requested_by=$1)::integer AS owned FROM offline_book_preparation
     WHERE state IN ('queued','running')`,[owner??null])).rows;
   if((rows[0]?.n??maxPending)>=maxPending||(rows[0]?.owned??0)>0){await c.query('ROLLBACK');return false;}
   await c.query(`INSERT INTO offline_book_preparation(book_id,revision,claim_id,state,requested_by) VALUES($1,$2,$3,'queued',$4)
    ON CONFLICT(book_id,revision) DO UPDATE SET state='queued',failure_reason=NULL,
      requested_by=EXCLUDED.requested_by,updated_at=clock_timestamp()
    WHERE (offline_book_preparation.state='failed' AND offline_book_preparation.updated_at<=clock_timestamp()-interval '1 minute')
       OR (offline_book_preparation.state='ready' AND offline_book_preparation.updated_at<=clock_timestamp()-interval '24 hours')`,
     [book.bookId,book.revision,randomUUID(),owner??null]);
   await c.query('COMMIT');
   return true;
  }catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}
  finally{c.release();}
 }
 async bind(bookId:string,revision:string,token:string){
  await this.opts.db.query(
   `WITH pinned AS (UPDATE offline_book_preparation SET updated_at=clock_timestamp()
     WHERE book_id=$2 AND revision=$3 AND state='ready' RETURNING book_id,revision)
     INSERT INTO offline_book_prepared_manifests(token_hash,book_id,revision) SELECT $1,book_id,revision FROM pinned ON CONFLICT DO NOTHING`,
   [createHash('sha256').update(token).digest('hex'),bookId,revision]);
 }
 async bound(bookId:string,token:string):Promise<string|null>{
  const found=await this.opts.db.query<{revision:string}>(
   `SELECT revision FROM offline_book_prepared_manifests WHERE token_hash=$1 AND book_id=$2 AND created_at>clock_timestamp()-interval '1 hour'`,
   [createHash('sha256').update(token).digest('hex'),bookId]);
  return found.rows[0]?.revision??null;
 }
 groupsFor(bookId:string,prepared:Pick<PreparedBook,'revision'|'parts'>){
  return planBookDownloadGroups(bookId,prepared.revision,prepared.parts,this.opts.groupThresholdBytes);
 }
 async eligible(bookId:string){return !!await this.opts.catalog.get(bookId);}
 async needsPreparation(bookId:string){
  const book=await this.opts.catalog.get(bookId);
  if(!book)return false;
  if(book.parts.some(part=>part.kind==='embedded'))return true;
  // Measure already-cataloged whole files without preparing or reading them.
  // Short-circuit where legacy book size or signed descriptor bounds cannot fit.
  let total=0,estimated=80;
  for(const part of book.parts){
   const sources=await this.opts.repository.resolve(part.mediaId);
   let size=0;
   for(const source of sources.slice(0,32)){
    const root=this.roots.get(source.rootId);
    if(!root||source.contentHash!==part.sourceHash)continue;
    try{
     const file=await (this.opts.openSource??openSecureLibrarySource)(root,source.relativePath);
     try{size=file.size;}finally{await file.handle.close();}
     if(size)break;
    }catch{}
   }
   if(!size)return false;
   if(size>chapterWorkerMaxBytes)return true;
   total+=size;estimated+=58+Math.ceil(size/maxChunk)*94;
   if(total>1024**3||estimated>45*1024)return true;
  }
  return false;
 }
 async ready(bookId:string):Promise<PreparedBook|null>{
  const book=await this.opts.catalog.get(bookId);
  if(!book)return null;
  const row=await this.row(book);
  if(row?.state!=='ready'||!row.fresh)return null;
  const path=join(await this.folder(row.claim_id),'parts.json');
  const h=await open(path,constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
  try{
   const info=await h.stat();
   if(!info.isFile()||info.nlink!==1||info.size<1||info.size>160*1024)throw Error('Invalid preparation');
   const raw:unknown=JSON.parse(await h.readFile('utf8'));
   if(!Array.isArray(raw)||raw.length!==book.parts.length)throw Error('Invalid preparation');
   let total=0;
   const parts=raw.map((part,index):PreparedPart=>{
    if(part?.id!==book.parts[index]?.chapterId||!Array.isArray(part.chunks)||part.chunks.length<1||part.chunks.length>512)throw Error('Invalid prepared chapter');
    return {id:part.id,chunks:part.chunks.map((chunk:Chunk)=>{
     if(!Number.isInteger(chunk?.size)||chunk.size<1||chunk.size>maxChunk||!digest.test(chunk?.sha256))throw Error('Invalid prepared chunk');
     total+=chunk.size;if(total>maxBook)throw Error('Invalid prepared book');
     return {size:chunk.size,sha256:chunk.sha256};
    })};
   });
   return {revision:book.revision,claimId:row.claim_id,parts};
  }finally{await h.close();}
 }
 async range(bookId:string,partId:string,chunk:Chunk,start:number,total:number,signal?:AbortSignal):Promise<{bytes:Buffer;revision:string}>{
  const ready=await this.ready(bookId);
  if(!ready||!ready.parts.some(part=>part.id===partId)||!identifier.test(partId))throw Error('Offline chapter unavailable');
  const h=await open(join(await this.folder(ready.claimId),partId),constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
  try{
   const info=await h.stat();
   if(!info.isFile()||info.size!==total||info.nlink!==1||start<0||start+chunk.size>total)throw Error('Offline chapter unavailable');
   const bytes=Buffer.alloc(chunk.size);
   for(let n=0;n<bytes.length;){signal?.throwIfAborted();const r=await h.read(bytes,n,bytes.length-n,start+n);if(!r.bytesRead)throw Error('Offline chapter unavailable');n+=r.bytesRead;}
   if(createHash('sha256').update(bytes).digest('hex')!==chunk.sha256)throw Error('Offline chapter changed');
   return {bytes,revision:ready.revision};
  }finally{await h.close();}
 }
 close(){this.stopping.abort();return this.active;}
 private async expire(c:PoolClient){
  await c.query(`DELETE FROM offline_book_prepared_manifests WHERE token_hash IN
   (SELECT token_hash FROM offline_book_prepared_manifests WHERE created_at<=clock_timestamp()-interval '1 hour' LIMIT 256)`);
  const expired=await c.query<{book_id:string;revision:string;claim_id:string}>(`
   SELECT book_id,revision,claim_id FROM offline_book_preparation
   WHERE (state='failed' AND updated_at<=clock_timestamp()-interval '1 hour') OR (state='ready' AND updated_at<=clock_timestamp()-interval '24 hours')
   ORDER BY updated_at LIMIT 32`);
  for(const row of expired.rows){
   await rm(await this.folder(row.claim_id),{recursive:true,force:true});
   await c.query('DELETE FROM offline_book_preparation WHERE book_id=$1 AND revision=$2 AND claim_id=$3',[row.book_id,row.revision,row.claim_id]);
  }
 }
 private async prepareNext():Promise<boolean>{
  const c=await this.opts.db.connect();let locked=false,claimId:string|undefined,folder:string|undefined,created=false;
  const signal=AbortSignal.any([this.stopping.signal,AbortSignal.timeout((this.opts.renderGroup?90:4)*60_000)]);
  try{
   locked=(await c.query<{ok:boolean}>('SELECT pg_try_advisory_lock($1) AS ok',[jobLock])).rows[0]?.ok===true;
   if(!locked)return false;
   await this.expire(c);
   // The advisory lock is tied to the worker connection. A running row after
   // reacquiring it represents a stopped worker, never a second live encoder.
   const picked=(await c.query<{book_id:string;revision:string;claim_id:string}>(`
    SELECT book_id,revision,claim_id FROM offline_book_preparation
    WHERE state IN ('queued','running') ORDER BY (state='running') DESC,updated_at LIMIT 1`)).rows[0];
   if(!picked)return false;
   claimId=picked.claim_id;
   const book=await this.opts.catalog.get(picked.book_id);
   if(book?.revision!==picked.revision){
    await rm(await this.folder(claimId),{recursive:true,force:true});
    await c.query("UPDATE offline_book_preparation SET state='failed',failure_reason='source',updated_at=clock_timestamp() WHERE claim_id=$1",[claimId]);
    return true;
   }
   const count=(await c.query("SELECT 1 FROM offline_book_preparation WHERE state='ready' LIMIT $1",[maxReady])).rows.length;
   if(count>=maxReady){
    // A prepared revision used in the last hour may still be transferring.
    // Remove only an inactive revision and its bindings, never browser bytes.
    const pruned=(await c.query<{claim_id:string}>(`DELETE FROM offline_book_preparation WHERE (book_id,revision)=(
      SELECT book_id,revision FROM offline_book_preparation WHERE state='ready'
      AND updated_at<=clock_timestamp()-interval '1 hour' ORDER BY updated_at LIMIT 1
      ) AND updated_at<=clock_timestamp()-interval '1 hour' RETURNING claim_id`)).rows[0];
    if(!pruned)throw new LimitExceeded();
    await rm(await this.folder(pruned.claim_id),{recursive:true,force:true});
   }
   const storage=await statfs(await this.root());
   if(storage.bavail*storage.bsize<maxBook+chapterWorkerMaxBytes)throw new LimitExceeded();
   folder=await this.folder(claimId);
   await c.query("UPDATE offline_book_preparation SET state='running',updated_at=clock_timestamp() WHERE claim_id=$1",[claimId]);
   await mkdir(folder,{mode:0o700,recursive:true});created=true;
   const completed=await this.resume(folder,book,signal);
   let total=[...completed.values()].reduce((n,part)=>n+part.chunks.reduce((v,chunk)=>v+chunk.size,0),0);
   const atMost=(part:BookPart)=>Math.min(maxBook-total,part.kind==='embedded'?chapterWorkerMaxBytes:maxGroupedChapterBytes);
   for(const part of book.parts){
    signal.throwIfAborted();
    if(completed.has(part.chapterId))continue;
    if(part.kind==='embedded'&&this.opts.renderGroup){
     const batch=book.parts.filter((item):item is EmbeddedPart=>item.kind==='embedded'&&item.mediaId===part.mediaId&&!completed.has(item.chapterId));
     const snap=await this.snapshot(part,signal);
     const gathered:Array<{id:string;chunks:Chunk[]}>=[];
     try{
      await this.opts.renderGroup(snap,batch,async(entry,input)=>{
       const result=await this.writePart(entry,folder!,atMost(entry),signal,writer=>pipeline(input,writer,{signal}));
       total+=result.bytes;gathered.push({id:entry.chapterId,chunks:result.chunks});
      },signal);
     }finally{await snap.release();}
     for(const entry of gathered)completed.set(entry.id,entry);
     await this.checkpoint(folder,completed);
    }else{
     const result=await this.part(part,folder,atMost(part),signal);
     completed.set(part.chapterId,{id:part.chapterId,chunks:result.chunks});total+=result.bytes;
     await this.checkpoint(folder,completed);
    }
   }
   const parts=book.parts.map(part=>{
    const moved=completed.get(part.chapterId);if(!moved)throw Error('Incomplete prepared chapters');return moved;
   });
   const index=JSON.stringify(parts);
   this.groupsFor(book.bookId,{revision:book.revision,parts});
   if(Buffer.byteLength(index)>160*1024)throw new LimitExceeded();
   await writeFile(join(folder,'parts.json'),index,{mode:0o400,flag:'wx'});
   if((await this.opts.catalog.get(book.bookId))?.revision!==book.revision)throw Error('Offline source changed');
   signal.throwIfAborted();
   await c.query("UPDATE offline_book_preparation SET state='ready',updated_at=clock_timestamp() WHERE claim_id=$1",[claimId]);
   await rm(join(folder,'checkpoint.json'),{force:true}).catch(()=>{});
   folder=undefined;return true;
  }catch(error){
   if(folder&&created&&error instanceof LimitExceeded)await rm(folder,{recursive:true,force:true}).catch(()=>{});
   if(claimId)await c.query("UPDATE offline_book_preparation SET state=$2,failure_reason=$3,updated_at=clock_timestamp() WHERE claim_id=$1",
    [claimId,this.stopping.signal.aborted?'queued':'failed',error instanceof LimitExceeded?'limit':'retry']).catch(()=>{});
   return !!claimId;
  }finally{
   if(locked)try{await c.query('SELECT pg_advisory_unlock($1)',[jobLock]);}catch{c.release(true);return false;}
   c.release();
  }
 }
 private async checkpoint(folder:string,parts:Map<string,PreparedPart>){
  const path=join(folder,'checkpoint.tmp'),encoded=JSON.stringify([...parts.values()]);
  if(Buffer.byteLength(encoded)>160*1024)throw new LimitExceeded();
  await writeFile(path,encoded,{mode:0o400,flag:'wx'});
  await rename(path,join(folder,'checkpoint.json'));
 }
 private async resume(folder:string,book:EmbeddedBook,signal:AbortSignal){
  const allowed=new Set(book.parts.map(part=>part.chapterId)),complete=new Map<string,PreparedPart>();
  const path=join(folder,'checkpoint.json');
  let handle:FileHandle|undefined;
  try{
   handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   const info=await handle.stat();if(!info.isFile()||info.size<1||info.size>160*1024)throw Error('Invalid offline checkpoint');
   const parts:unknown=JSON.parse(await handle.readFile('utf8'));
   if(!Array.isArray(parts)||parts.length>allowed.size)throw Error('Invalid offline checkpoint');
   let total=0;
   for(const part of parts){
    if(!allowed.has(part?.id)||complete.has(part.id)||!Array.isArray(part.chunks)||!part.chunks.length||part.chunks.length>512)throw Error('Invalid offline checkpoint');
    const file=await open(join(folder,part.id),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
     const details=await file.stat();
     if(!details.isFile()||details.nlink!==1||details.size<1)throw Error('Invalid offline checkpoint');
     let offset=0;
     for(const chunk of part.chunks){
      signal.throwIfAborted();
      if(!Number.isSafeInteger(chunk?.size)||chunk.size<1||chunk.size>maxChunk||
       !digest.test(chunk?.sha256)||offset+chunk.size>details.size)throw Error('Invalid offline checkpoint');
      const bytes=Buffer.alloc(chunk.size);
      for(let n=0;n<bytes.length;){const r=await file.read(bytes,n,bytes.length-n,offset+n);if(!r.bytesRead)throw Error('Invalid offline checkpoint');n+=r.bytesRead;}
      if(createHash('sha256').update(bytes).digest('hex')!==chunk.sha256)throw Error('Invalid offline checkpoint');
      offset+=chunk.size;
     }
     if(offset!==details.size||(total+=offset)>maxBook)throw Error('Invalid offline checkpoint');
     complete.set(part.id,part);
    }finally{await file.close();}
   }
  }catch{signal.throwIfAborted();complete.clear();}
  finally{await handle?.close();}
  for(const name of await readdir(folder)){
   if(name==='checkpoint.json'&&complete.size||complete.has(name))continue;
   await rm(join(folder,name),{force:true,recursive:true});
  }
  return complete;
 }
 private async snapshot(part:BookPart,signal:AbortSignal):Promise<VerifiedSnapshot>{
  const candidates=await this.opts.repository.resolve(part.mediaId);
  for(const source of candidates.slice(0,32)){
   signal.throwIfAborted();
   const root=this.roots.get(source.rootId);
   if(!root||source.id!==part.mediaId||source.kind!=='audiobook'||source.availability!=='ready'||source.contentHash!==part.sourceHash||
    part.kind==='embedded'&&!/\.(m4a|m4b|mp3)$/i.test(source.relativePath))continue;
   let original:Awaited<ReturnType<SecureSourceOpener>>|undefined;
   try{
    original=await(this.opts.openSource??openSecureLibrarySource)(root,source.relativePath);
    const snapshot=await this.opts.snapshots.prepare(original.handle,part.sourceHash,signal);
    try{await original.validate?.();return snapshot;}catch(error){await snapshot.release();throw error;}
   }catch{signal.throwIfAborted();}
   finally{await original?.handle.close().catch(()=>{});}
  }
  throw Error('Offline source unavailable');
 }
 private async part(part:BookPart,folder:string,max:number,signal:AbortSignal){
  if(!identifier.test(part.chapterId)||max<1)throw new LimitExceeded();
  const snap=await this.snapshot(part,signal);
  try{
   return await this.writePart(part,folder,max,signal,async destination=>{
    if(part.kind==='whole_file'){
     if(snap.size>max)throw new LimitExceeded();
     await pipeline(offlineSnapshotBytes(snap,signal),destination,{signal});
    }else await this.opts.render(snap,part,destination,signal);
   });
  }finally{await snap.release();}
 }
 private async writePart(part:BookPart,folder:string,max:number,signal:AbortSignal,write:(destination:Writable)=>Promise<void>){
  if(!identifier.test(part.chapterId)||max<1)throw new LimitExceeded();
  const path=join(folder,part.chapterId);
  let out:FileHandle|undefined;
  try{
   out=await open(path,constants.O_RDWR|constants.O_EXCL|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
   const output=out;let written=0;
   const destination=new Writable({write(chunk:Buffer,_,done){
    void(async()=>{
     signal.throwIfAborted();
     if(written+chunk.length>max)throw new LimitExceeded();
     for(let read=0;read<chunk.length;){signal.throwIfAborted();const r=await output.write(chunk,read,chunk.length-read,written);if(!r.bytesWritten)throw Error('Offline write failed');read+=r.bytesWritten;written+=r.bytesWritten;}
    })().then(()=>done(),done);
   }});
   await write(destination);
   await out.sync();
   const {size}=await out.stat();if(size<1||size>max)throw new LimitExceeded();
   const chunks:Chunk[]=[],buffer=Buffer.alloc(Math.min(maxChunk,size));
   for(let offset=0;offset<size;){
    const length=Math.min(maxChunk,size-offset);
    for(let read=0;read<length;){signal.throwIfAborted();const r=await out.read(buffer,read,length-read,offset+read);if(!r.bytesRead)throw Error('Offline read failed');read+=r.bytesRead;}
    chunks.push({size:length,sha256:createHash('sha256').update(buffer.subarray(0,length)).digest('hex')});offset+=length;
   }
   await chmod(path,0o400);
   return {bytes:size,chunks};
  }finally{await out?.close();}
 }
}
