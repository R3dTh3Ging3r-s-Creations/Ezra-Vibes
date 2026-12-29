import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {MediaRepository} from '../../db/repositories/media-repository.js';
import {BookRepository} from '../audiobooks/book-repository.js';
import {reconcileBookMoves} from '../audiobooks/portable-book-moves.js';
import {publishBookGroups} from '../audiobooks/portable-book-groups.js';
import {assertNoPendingPublication} from '../uploads/publication-reservations.js';
import {LibraryMediaAdmission} from './media-admission.js';
import {Scanner,ScanEntryLimitError,ScanInventoryLimitError,type LibraryRoot,type LeafWork,type ScanDirectory,type ScanProgress,type ObservedSource,type VerifiedSourceIdentity} from './scanner.js';
import {openScanMetadataRuntime,resolveScanMetadataProfile} from './scan-metadata-profile.js';

export interface PortableScanReport {checked:number;added:number;updated:number;skipped:number}
interface Options {
 pool:Pool;jobId:string;root:LibraryRoot;actorId:string;signal?:AbortSignal;
 onProgress?:(report:PortableScanReport)=>Promise<void>|void;
 environment?:NodeJS.ProcessEnv;
 verifyMount?:ConstructorParameters<typeof Scanner>[0]['verifyMount'];
 mountGeneration?:ConstructorParameters<typeof Scanner>[0]['mountGeneration'];
}
class PortableScanError extends Error {
 readonly resumable=true;
 constructor(readonly code:string,message:string,cause?:unknown){super(message,{cause});}
}
function setting(value:string|undefined,fallback:number,max:number){
 if(value===undefined||value==='')return fallback;
 if(!/^[1-9]\d*$/.test(value)||Number(value)>max)throw new PortableScanError('invalid_scan_settings','Invalid scanner safety setting');
 return Number(value);
}
async function* directories(client:PoolClient,root:string,attempt:string){
 let branch='',path='';
 for(;;){
  const rows:ScanDirectory[]=(await client.query<{identity:ScanDirectory}>(`SELECT identity FROM portable_scan_directories
   WHERE root_id=$1 AND attempt=$2 AND (branch,path)>($3,$4) ORDER BY branch,path LIMIT 256`,[root,attempt,branch,path])).rows.map(row=>row.identity);
  if(!rows.length)return;
  for(const row of rows)yield row;
  ({branch,path}=rows.at(-1)!);
 }
}
async function* changed(client:PoolClient,root:string,attempt:string,signal?:AbortSignal){
 let after='';
 for(;;){
  signal?.throwIfAborted();
  // Do not read a whole page of large embedded-chapter payloads into Node.
  const page=await client.query<{observation:ObservedSource}>(`
   WITH candidates AS MATERIALIZED (
    SELECT relative_path,payload_bytes AS size FROM portable_scan_files
    WHERE root_id=$1 AND attempt=$2 AND NOT published AND relative_path>$3 ORDER BY relative_path LIMIT 64
   ), bounded AS (
    SELECT relative_path,coalesce(sum(size) OVER(ORDER BY relative_path ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS offset_bytes FROM candidates
   ) SELECT f.observation FROM bounded b JOIN portable_scan_files f ON f.root_id=$1 AND f.relative_path=b.relative_path
   WHERE b.offset_bytes<1048576 ORDER BY b.relative_path`,[root,attempt,after]);
  if(!page.rows.length)return;
  for(const row of page.rows){signal?.throwIfAborted();after=row.observation.relativePath;yield row.observation;}
 }
}
export async function scanRoot(options:Options):Promise<PortableScanReport>{
 const {pool,jobId,root,actorId,signal}=options,env=options.environment??process.env;
 const maxEntries=setting(env.VIBES_SCAN_MAX_ENTRIES,250_000,16_000_000);
 const maxInventoryBytes=setting(env.VIBES_SCAN_MAX_INVENTORY_MIB,4096,131072)*1024*1024;
 const profile=resolveScanMetadataProfile({...env,MEDIA_SCAN_METADATA_PROFILE:env.MEDIA_SCAN_METADATA_PROFILE??'reuse16-recording-ids-v1',MEDIA_AUDIOBOOK_EMBEDDED_CREDITS_SCAN:'true'});
 const runtime=openScanMetadataRuntime(profile,root.kind);
 const parser=root.kind==='track'?profile.plainPolicy:profile.creditsPolicy;
 const attempt=randomUUID(),report={checked:0,added:0,updated:0,skipped:0};
 let scope='',lastProgress=0;
 const fingerprint=(identity:VerifiedSourceIdentity)=>JSON.stringify([scope,identity.device,identity.inode,identity.size,identity.mtimeNs,identity.ctimeNs]);
 const progress=async()=>{
  if(Date.now()-lastProgress>=750){lastProgress=Date.now();await options.onProgress?.({...report});}
 };
 try{
  return await new LibraryMediaAdmission(pool).run(async client=>{
   const receipt=(await client.query<{report:PortableScanReport}>('SELECT report FROM portable_scan_receipts WHERE job_id=$1 AND root_id=$2',[jobId,root.id])).rows[0];
   if(receipt)return receipt.report;
   await assertNoPendingPublication(client,root.id);
   const checkMoves=root.kind==='audiobook' && Boolean((await client.query(`SELECT 1 FROM audiobook_group_reviews
    WHERE root_id=$1 AND reason='large_folder' AND resolved_at IS NULL LIMIT 1`,[root.id])).rowCount);
   const stage=await pool.connect();
   // Disconnecting the staging client fails this attempt. Checkpoints already
   // committed through it remain valid for a fresh verified walk.
   let stageFailure:Error|undefined;
   const lost=(error:Error)=>{stageFailure=error;};stage.on('error',lost);
   try{
    let retainedBytes=Number((await stage.query<{bytes:string}>('SELECT coalesce(sum(payload_bytes),0)::text bytes FROM portable_scan_files WHERE root_id=$1',[root.id])).rows[0]!.bytes);
    if(retainedBytes>maxInventoryBytes)throw new ScanInventoryLimitError();
    const scanner=new Scanner({
     roots:[root],signal,verifyMount:options.verifyMount,mountGeneration:options.mountGeneration,
     limits:{maxEntries,maxInventoryBytes},collectAudiobookCredits:true,metadataReader:runtime.reader,
     checkpoint:{
      rootIdentity(identity){scope=createHash('sha256').update(JSON.stringify([root,identity,parser])).digest('hex');},
      async resumeLeaf(dir,anchoredPath,verifyFile){
       const prior=(await stage.query<{attempt:string;leaf_work:LeafWork}>(`SELECT attempt,leaf_work FROM portable_scan_directories
        WHERE root_id=$1 AND branch=$2 AND path=$3 AND identity=$4 AND leaf_job=$5 AND leaf_scope=$6`,[root.id,dir.branch,dir.path,dir,jobId,scope])).rows[0];
       if(!prior)return undefined;
       if(prior.leaf_work.audio){
        // A directory timestamp detects renames, never writes to its files.
        // Cheaply re-open each audio file on the pinned directory handle and
        // compare all fingerprint fields. Unparseable audio always rewalks.
        let after='',verified=0;
        for(;;){
         const rows=(await stage.query<{relative_path:string;fingerprint:string}>(`SELECT f.relative_path,f.fingerprint FROM portable_scan_files f
          WHERE root_id=$1 AND regexp_replace(relative_path,'(^|/)[^/]+$','')=$2 AND relative_path>$3 AND (f.published OR f.attempt=$4)
          ORDER BY relative_path LIMIT 128`,[root.id,dir.path,after,prior.attempt])).rows;
         if(!rows.length)break;
         for(const row of rows){
          signal?.throwIfAborted();
          const handle=await open(join(anchoredPath,basename(row.relative_path)),constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK)
           .catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return undefined;throw error;});
          if(!handle)return undefined;
          try{await verifyFile(row.relative_path,handle);const stat=await handle.stat({bigint:true});
           if(!stat.isFile()||fingerprint({device:String(stat.dev),inode:String(stat.ino),size:String(stat.size),mtimeNs:String(stat.mtimeNs),ctimeNs:String(stat.ctimeNs)})!==row.fingerprint)return undefined;
          }finally{await handle.close();}
          verified++;after=row.relative_path;
         }
        }
        if(verified!==prior.leaf_work.audio)return undefined;
       }
       // Keep the original eligible observations together even across another
       // crash between these two writes.
       await stage.query(`WITH marked AS (UPDATE portable_scan_files SET attempt=$4
        WHERE root_id=$1 AND regexp_replace(relative_path,'(^|/)[^/]+$','')=$3 AND (NOT published OR $6) AND attempt=$5)
        UPDATE portable_scan_directories SET attempt=$4 WHERE root_id=$1 AND branch=$2 AND path=$3`,[root.id,dir.branch,dir.path,attempt,prior.attempt,checkMoves]);
       report.skipped+=prior.leaf_work.unchanged;await progress();
       return prior.leaf_work;
      },
      async saveLeaf(dir,work){
       // The visitor counts both parsed checkpoint reuses and catalog hits.
       // Only already-published files count as unchanged on the admin screen.
       const staged=(await stage.query<{n:number}>(`SELECT count(*)::int n FROM portable_scan_files WHERE root_id=$1
        AND regexp_replace(relative_path,'(^|/)[^/]+$','')=$2 AND NOT published AND attempt=$3`,[root.id,dir.path,attempt])).rows[0]!.n;
       await stage.query(`UPDATE portable_scan_directories SET leaf_job=$4,leaf_scope=$5,leaf_work=$6
        WHERE root_id=$1 AND branch=$2 AND path=$3`,[root.id,dir.branch,dir.path,jobId,scope,{...work,unchanged:work.audio-staged}]);
      },
      async seenDirectory(dir){
       await stage.query(`INSERT INTO portable_scan_directories(root_id,branch,path,identity,attempt) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(root_id,branch,path) DO UPDATE SET identity=excluded.identity,attempt=excluded.attempt,leaf_job=null,leaf_scope=null,leaf_work=null`,[root.id,dir.branch,dir.path,dir,attempt]);
      },
      directories:()=>directories(stage,root.id,attempt),
      async tick(){await progress();},
      async reuse(path,id){
       signal?.throwIfAborted();
       const row=(await stage.query<{published:boolean;valid:boolean}>(`
        SELECT f.published,EXISTS(SELECT 1 FROM source_files s WHERE s.root_id=f.root_id AND s.relative_path=f.relative_path AND s.present
         AND s.content_hash=f.observation->>'contentHash') valid FROM portable_scan_files f WHERE f.root_id=$1 AND f.relative_path=$2 AND f.fingerprint=$3`,
        [root.id,path,fingerprint(id)])).rows[0];
       if(!row)return false;
       if(row.published&&row.valid){
        if(checkMoves)await stage.query('UPDATE portable_scan_files SET attempt=$3 WHERE root_id=$1 AND relative_path=$2',[root.id,path,attempt]);
        report.skipped++;
       }
       else await stage.query('UPDATE portable_scan_files SET attempt=$3,published=false WHERE root_id=$1 AND relative_path=$2',[root.id,path,attempt]);
       await progress();return true;
      }
     },
     async onVerifiedSource(source,id){
      const bytes=Buffer.byteLength(JSON.stringify(source))+512;
      const saved=await stage.query<{delta:number}>(`WITH previous AS MATERIALIZED (
        SELECT coalesce((SELECT payload_bytes FROM portable_scan_files WHERE root_id=$1 AND relative_path=$2),0) AS bytes
       ), saved AS (
        INSERT INTO portable_scan_files(root_id,relative_path,fingerprint,observation,attempt,payload_bytes)
        SELECT $1,$2,$3,$4::jsonb,$5::uuid,$6::int FROM previous WHERE $6::bigint-previous.bytes<=$7::bigint
        ON CONFLICT(root_id,relative_path) DO UPDATE SET fingerprint=excluded.fingerprint,observation=excluded.observation,
          attempt=excluded.attempt,published=false,payload_bytes=excluded.payload_bytes RETURNING payload_bytes
       ) SELECT saved.payload_bytes-previous.bytes AS delta FROM saved,previous`,
       [root.id,source.relativePath,fingerprint(id),source,attempt,bytes,maxInventoryBytes-retainedBytes]);
      if(!saved.rows.length)throw new ScanInventoryLimitError();
      retainedBytes+=saved.rows[0]!.delta;
      await progress();
     },
     reconcile:async()=>{throw Error('Portable scan requires streaming');},
     async reconcileStreamed(){
      if(stageFailure)throw stageFailure;
      const missing=(await client.query(`SELECT 1 FROM portable_scan_directories WHERE root_id=$1 AND published AND attempt<>$2 LIMIT 1`,[root.id,attempt])).rowCount;
      const legacyMissing=(await client.query(`SELECT 1 FROM source_files s WHERE s.root_id=$1 AND s.present AND strpos(s.relative_path,'/')>0
       AND NOT EXISTS(SELECT 1 FROM portable_scan_directories d WHERE d.root_id=s.root_id AND d.attempt=$2 AND d.path=regexp_replace(s.relative_path,'/[^/]+$','')) LIMIT 1`,[root.id,attempt])).rowCount;
      if(missing||legacyMissing)throw new PortableScanError('source_unavailable','Previously indexed directory unavailable');
      // A bind mount, parser revision or timestamp can change the fingerprint
      // without changing the actual catalog observation. Adopt the verified
      // checkpoint in this transaction and leave catalog rows untouched.
      const revalidated=await client.query(`UPDATE portable_scan_files f SET published=true
       FROM source_files s JOIN source_metadata_snapshots tags ON tags.source_file_id=s.id
       JOIN media_items m ON m.id=s.media_item_id
       WHERE f.root_id=$1 AND f.attempt=$2 AND NOT f.published
        AND s.root_id=f.root_id AND s.relative_path=f.relative_path AND s.present AND m.availability='ready'
        AND s.content_hash=f.observation->>'contentHash' AND m.content_sha256=s.content_hash
        AND tags.content_hash=s.content_hash AND tags.kind=f.observation->>'kind' AND tags.title=f.observation->>'title'
        AND (NOT tags.metadata_truncated AND tags.metadata=f.observation->'metadata'
         OR tags.metadata_truncated AND m.kind=tags.kind AND m.metadata=f.observation->'metadata')`,[root.id,attempt]);
      report.skipped+=revalidated.rowCount??0;
      const counts=(await client.query<{added:number;updated:number;bytes:string}>(`SELECT count(*) FILTER(WHERE s.id IS NULL)::int added,
       count(*) FILTER(WHERE s.id IS NOT NULL)::int updated,coalesce(sum(octet_length(f.observation::text)),0)::text bytes
       FROM portable_scan_files f LEFT JOIN source_files s ON s.root_id=f.root_id AND s.relative_path=f.relative_path
       WHERE f.root_id=$1 AND f.attempt=$2 AND NOT f.published`,[root.id,attempt])).rows[0]!;
      if(Number(counts.bytes)>maxInventoryBytes)throw new ScanInventoryLimitError();
      const repository=new MediaRepository(pool);
      const result=await repository.reconcileSourcesInTransaction(client,root.id,changed(client,root.id,attempt,signal),actorId,
       root.kind==='audiobook'?async()=>{
        const moved=checkMoves && await reconcileBookMoves(client,root.id,attempt,jobId,actorId);
        if(counts.added||counts.updated||moved)await publishBookGroups(client,root.id,attempt,new BookRepository(pool),signal);
       }:undefined,
       undefined,undefined,true);
      await client.query('UPDATE portable_scan_files SET published=true WHERE root_id=$1 AND attempt=$2 AND NOT published',[root.id,attempt]);
      await client.query('UPDATE portable_scan_directories SET published=true WHERE root_id=$1 AND attempt=$2 AND NOT published',[root.id,attempt]);
      await client.query('DELETE FROM portable_scan_files WHERE root_id=$1 AND attempt<>$2 AND NOT published',[root.id,attempt]);
      await client.query('DELETE FROM portable_scan_directories WHERE root_id=$1 AND attempt<>$2 AND NOT published',[root.id,attempt]);
      report.added=counts.added;report.updated=counts.updated;
      await client.query('INSERT INTO portable_scan_receipts VALUES($1,$2,$3)',[jobId,root.id,report]);
      return result;
     }
    });
    await scanner.scanRoot(root.id,(p:ScanProgress)=>{report.checked=p.filesChecked??0;});
    return report;
   }finally{stage.off('error',lost);stage.release(stageFailure);}
  },{signal,durablePublication:true});
 }catch(error){
  if(error instanceof PortableScanError)throw error;
  const message=error instanceof Error?error.message:'';
  const code=signal?.aborted?'scan_interrupted':error instanceof ScanEntryLimitError?'entry_limit':
   error instanceof ScanInventoryLimitError?'inventory_limit':message.includes('Audiobook group safety')?'book_group_limit':
   /[Mm]ount|[Dd]irectory|ENOENT|EACCES|ENOTDIR|identity changed|union source|library root|nested filesystem/.test(message)?'source_unavailable':'scan_failed';
  throw new PortableScanError(code,message,error);
 }finally{await runtime.close();}
}
