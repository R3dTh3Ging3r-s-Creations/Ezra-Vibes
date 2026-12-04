import {isNativeUnion,nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import type {PublicationRequestGuard} from './publication-request-worker.js';
import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,open,readFile,realpath,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import type {Pool} from 'pg';
import type {GuardedMediaAdmission} from '../library/guarded-media-admission.js';
import {verifyLinuxMount,type MountIdentity} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {normalizedAudioExtension} from '../media/format-policy.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableUploadError} from './resumable-session-store.js';
import {withSessionIoFence} from './session-io-fence.js';
import {PublicationReservations} from './publication-reservations.js';
import {samePublicationGenerations,type MountGenerationProbe,type PublicationGenerations,type PersistedGeneration} from './mount-generation.js';
import {publicationIdentity,publicationRootIdentity} from './publication-root-attestation.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const within=(parent:string,child:string)=>{const value=relative(resolve(parent),resolve(child));return value===''||value!=='..'&&!value.startsWith('..'+sep)&&!isAbsolute(value);};
const privateStat=(info:{uid:number;mode:number})=>info.uid===process.getuid?.()&&(info.mode&0o077)===0;
async function mount(file:FileHandle,identity:MountIdentity|void){if(!identity)return;const info=await readFile(`/proc/self/fdinfo/${file.fd}`,'utf8');if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();}
async function digest(file:FileHandle,size:number,signal:AbortSignal):Promise<string>{const hash=createHash('sha256');for(let offset=0;offset<size;){signal.throwIfAborted();const data=Buffer.alloc(Math.min(65536,size-offset)),read=await file.read(data,0,data.length,offset);signal.throwIfAborted();if(!read.bytesRead)throw new ResumableUploadError();hash.update(data.subarray(0,read.bytesRead));offset+=read.bytesRead;}return hash.digest('hex');}
type ApprovedRow={id:string;owner_profile_id:string;kind:'track'|'audiobook';filename:string;size_bytes:string;content_sha256:string;status:string;assembly_reserved:boolean;title:string;metadata:unknown;review_status:string;approved_by:string|null};
type Publication={reviewId:string;mediaId:string;rootId:string;relativePath:string;state:'published_cleanup_pending'|'published'};

/** Guarded publisher. All scans and publishers MUST use the same guarded
 * physical admission root. A published private session still consumes quota
 * until a separately implemented, durable cleanup removes its staged bytes. */
export class ApprovedUploadPublisher {
 private readonly roots:LibraryRoot[];private readonly quarantine:QuarantineRoot;
 private readonly verify:(root:NativeLibraryRoot|QuarantineRoot)=>Promise<MountIdentity|void>;
 constructor(private readonly options:{database:Pool;admission:GuardedMediaAdmission;quarantineRoot:QuarantineRoot;libraryRoots:readonly LibraryRoot[];verifyMount?:(root:NativeLibraryRoot|QuarantineRoot)=>Promise<MountIdentity|void>;generation?:{attest:()=>Promise<PublicationGenerations>;probe:MountGenerationProbe}}){
  this.quarantine={...options.quarantineRoot};this.roots=options.libraryRoots.map(root=>({...root}));this.verify=options.verifyMount??(root=>verifyLinuxMount({...root,purpose:'library'}));
  if(this.quarantine.identityMode!==undefined||this.quarantine.purpose!=='quarantine'||!this.roots.length||!isAbsolute(this.quarantine.canonicalPath)||this.roots.flatMap(nativeLibraryRoots).some(root=>root.purpose!=='library'||!isAbsolute(root.canonicalPath)||within(root.canonicalPath,this.quarantine.canonicalPath)||within(this.quarantine.canonicalPath,root.canonicalPath))||new Set(this.roots.map(root=>root.id)).size!==this.roots.length)throw new ResumableUploadError('invalid');
 }
 async publish(sessionId:string,rootId:string,guard?:PublicationRequestGuard):Promise<Publication>{
  if(process.platform!=='linux'||!uuid.test(sessionId)||typeof rootId!=='string')throw new ResumableUploadError('invalid');
  const target=this.roots.find(root=>root.id===rootId);if(!target||isNativeUnion(target))throw new ResumableUploadError();const controller=new AbortController();
  return this.options.admission.runPhases(async transaction=>{
   const generation=await this.options.generation?.attest();
   const attestAgain=async()=>{
    if(!generation)return;
    const current=await this.options.generation!.attest();
    if(current.root!==generation.root||current.quarantine!==generation.quarantine)throw new ResumableUploadError();
   };
   const attested=await publicationRootIdentity(target,root=>this.verify(root),undefined,this.options.generation?.probe);
   if((guard&&!generation)||(generation&&attested.generation!==generation.root))throw new ResumableUploadError();
   const reservations=new PublicationReservations();
   await transaction(async client=>{
    await guard?.authorize(client);
    if((await client.query('SELECT 1 FROM resumable_upload_publications WHERE session_id=$1',[sessionId])).rowCount)return;
    const item=await client.query<{kind:string}>('SELECT kind FROM resumable_upload_sessions WHERE id=$1',[sessionId]);if(item.rows[0]?.kind!==target.kind)throw new ResumableUploadError();
    await attestAgain();
    await reservations.reserve(client,sessionId,rootId,attested.identity,async name=>{const result=await publicationRootIdentity(target,root=>this.verify(root),name,this.options.generation?.probe);if(result.identity!==attested.identity||generation&&result.generation!==generation.root)throw new ResumableUploadError();return result.absent;},generation);
   });
   return transaction(async client=>{
   const publish=async():Promise<Publication>=>{
   controller.signal.throwIfAborted();
   await attestAgain();
   const journal=await client.query<PersistedGeneration & {media_item_id:string;root_id:string;relative_path:string;pending_cleanup:boolean}>('SELECT p.media_item_id,p.root_id,p.relative_path,p.root_generation,p.quarantine_generation,(s.id IS NOT NULL) AS pending_cleanup FROM resumable_upload_publications p LEFT JOIN resumable_upload_sessions s ON s.id=p.session_id WHERE p.session_id=$1',[sessionId]);
   if(journal.rows[0]){const existing=journal.rows[0];if(existing.root_id!==rootId||!samePublicationGenerations(existing,generation))throw new ResumableUploadError();return {reviewId:sessionId,mediaId:existing.media_item_id,rootId:existing.root_id,relativePath:existing.relative_path,state:existing.pending_cleanup?'published_cleanup_pending':'published'};}
   const exclusion=await client.query<{relative_path:string;content_sha256:string}>('SELECT relative_path,content_sha256 FROM resumable_upload_publication_reservations WHERE session_id=$1 AND root_id=$2 AND root_identity=$3 AND root_generation IS NOT DISTINCT FROM $4 AND quarantine_generation IS NOT DISTINCT FROM $5 FOR UPDATE',[sessionId,rootId,attested.identity,generation?.root??null,generation?.quarantine??null]);if(!exclusion.rows[0])throw new ResumableUploadError();
   const row=(await client.query<ApprovedRow>(`SELECT s.*,r.title,r.metadata,r.status AS review_status,r.approved_by FROM resumable_upload_sessions s JOIN resumable_upload_reviews r ON r.session_id=s.id AND r.owner_profile_id=s.owner_profile_id WHERE s.id=$1 FOR UPDATE OF s,r`,[sessionId])).rows[0];
   if(!row||row.status!=='approved_unpublished'||row.review_status!=='approved_unpublished'||!row.approved_by||!row.assembly_reserved||row.kind!==target.kind)throw new ResumableUploadError();
   const extension=normalizedAudioExtension(row.filename);if(!extension||row.kind==='track'&&extension==='.m4b')throw new ResumableUploadError();const relativePath=`${row.id}${extension}`;if(exclusion.rows[0].relative_path!==relativePath||exclusion.rows[0].content_sha256!==row.content_sha256)throw new ResumableUploadError();
   await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   const prior=await client.query<{id:string;kind:string;availability:string}>('SELECT id,kind,availability FROM media_items WHERE content_sha256=$1 FOR UPDATE',[row.content_sha256]);
   if(prior.rows[0]&&(prior.rows[0].kind!==row.kind||prior.rows[0].availability==='quarantined'))throw new ResumableUploadError();
   const sourceBefore=await client.query<{media_item_id:string;content_hash:string|null}>('SELECT media_item_id,content_hash FROM source_files WHERE root_id=$1 AND relative_path=$2 FOR UPDATE',[rootId,relativePath]);
   if(sourceBefore.rows[0]&&(!prior.rows[0]||sourceBefore.rows[0].media_item_id!==prior.rows[0].id||sourceBefore.rows[0].content_hash!==row.content_sha256))throw new ResumableUploadError();
   await withSessionIoFence(this.quarantine,row.id,root=>this.verify(root),()=>this.copy(row,target,relativePath,controller.signal,attested.identity,generation));
   await attestAgain();
   controller.signal.throwIfAborted();
   let mediaId=prior.rows[0]?.id;
   if(!mediaId){const inserted=await client.query<{id:string}>(`INSERT INTO media_items(id,kind,title,metadata,availability,content_sha256) VALUES($1,$2,$3,$4,'ready',$5) ON CONFLICT(content_sha256) DO NOTHING RETURNING id`,[randomUUID(),row.kind,row.title,JSON.stringify(row.metadata),row.content_sha256]);mediaId=inserted.rows[0]?.id;
    if(!mediaId){const raced=await client.query<{id:string;kind:string;availability:string}>('SELECT id,kind,availability FROM media_items WHERE content_sha256=$1 FOR UPDATE',[row.content_sha256]);if(!raced.rows[0]||raced.rows[0].kind!==row.kind||raced.rows[0].availability==='quarantined')throw new ResumableUploadError();mediaId=raced.rows[0].id;}}
   const source=await client.query<{id:string}>(`INSERT INTO source_files(id,media_item_id,root_id,relative_path,content_hash,present) VALUES($1,$2,$3,$4,$5,true)
    ON CONFLICT(root_id,relative_path) DO UPDATE SET present=true WHERE source_files.media_item_id=EXCLUDED.media_item_id AND source_files.content_hash=EXCLUDED.content_hash RETURNING id`,[randomUUID(),mediaId,rootId,relativePath,row.content_sha256]);if(!source.rows[0])throw new ResumableUploadError();
   await client.query(`INSERT INTO source_metadata_snapshots(source_file_id,content_hash,kind,title,metadata,metadata_truncated) VALUES($1,$2,$3,$4,$5,false) ON CONFLICT(source_file_id) DO NOTHING`,[source.rows[0].id,row.content_sha256,row.kind,row.title,JSON.stringify(row.metadata)]);
   const matching=await client.query('SELECT 1 FROM source_metadata_snapshots WHERE source_file_id=$1 AND content_hash=$2 AND kind=$3',[source.rows[0].id,row.content_sha256,row.kind]);if(!matching.rowCount)throw new ResumableUploadError();
   await client.query("UPDATE media_items SET availability='ready' WHERE id=$1 AND kind=$2 AND availability='missing'",[mediaId,row.kind]);
   await client.query('INSERT INTO resumable_upload_publications(session_id,owner_profile_id,media_item_id,kind,content_sha256,root_id,relative_path,approved_by,root_generation,quarantine_generation) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[row.id,row.owner_profile_id,mediaId,row.kind,row.content_sha256,rootId,relativePath,row.approved_by,generation?.root??null,generation?.quarantine??null]);
   const finalized=await client.query('DELETE FROM resumable_upload_publication_reservations WHERE session_id=$1 AND root_id=$2 AND root_identity=$3 AND relative_path=$4 AND content_sha256=$5 AND root_generation IS NOT DISTINCT FROM $6 AND quarantine_generation IS NOT DISTINCT FROM $7',[row.id,rootId,attested.identity,relativePath,row.content_sha256,generation?.root??null,generation?.quarantine??null]);if(finalized.rowCount!==1)throw new ResumableUploadError();
   await client.query("UPDATE resumable_upload_sessions SET status='published_cleanup_pending' WHERE id=$1 AND status='approved_unpublished'",[row.id]);
   await client.query("UPDATE resumable_upload_reviews SET status='published' WHERE session_id=$1 AND status='approved_unpublished'",[row.id]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,'resumable_upload.published','resumable_upload',$3,$4)",[randomUUID(),row.approved_by,row.id,JSON.stringify({mediaId,rootId,contentHash:row.content_sha256})]);
   await attestAgain();
   return {reviewId:row.id,mediaId,rootId,relativePath,state:'published_cleanup_pending'};
   };
   return guard?guard.finalize(client,publish):publish();
   },{onConnectionLost:()=>controller.abort(new Error('Publication admission lost'))});
  });
 }
 private async copy(row:ApprovedRow,target:NativeLibraryRoot,relativePath:string,signal:AbortSignal,expectedRootIdentity:string,generation?:PublicationGenerations):Promise<void>{
  const checkGeneration=async(file:FileHandle,expected:string|undefined)=>{
   if(generation&&await this.options.generation!.probe(file)!==expected)throw new ResumableUploadError();
  };
  signal.throwIfAborted();const sourceRoot=resolve(this.quarantine.canonicalPath),targetRoot=resolve(target.canonicalPath),sourceIdentity=await this.verify(this.quarantine),targetIdentity=await this.verify(target);
  if(await realpath(sourceRoot).catch(()=>null)!==sourceRoot||await realpath(targetRoot).catch(()=>null)!==targetRoot||within(sourceRoot,targetRoot)||within(targetRoot,sourceRoot))throw new ResumableUploadError();
  const sourceBefore=await lstat(sourceRoot),targetBefore=await lstat(targetRoot);if(!sourceBefore.isDirectory()||sourceBefore.isSymbolicLink()||!privateStat(sourceBefore)||!targetBefore.isDirectory()||targetBefore.isSymbolicLink())throw new ResumableUploadError();
  const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW,source=await open(sourceRoot,flags);
  try{const sourceStat=await source.stat();await mount(source,sourceIdentity);await checkGeneration(source,generation?.quarantine);if(!sourceStat.isDirectory()||!privateStat(sourceStat)||sourceStat.dev!==sourceBefore.dev||sourceStat.ino!==sourceBefore.ino)throw new ResumableUploadError();
   const sessionPath=join(`/proc/self/fd/${source.fd}`,row.id),entry=await lstat(sessionPath);if(!entry.isDirectory()||entry.isSymbolicLink()||!privateStat(entry)||entry.dev!==sourceStat.dev)throw new ResumableUploadError();
   const session=await open(sessionPath,flags);
   try{const sessionStat=await session.stat();await mount(session,sourceIdentity);if(!sessionStat.isDirectory()||!privateStat(sessionStat)||sessionStat.dev!==entry.dev||sessionStat.ino!==entry.ino)throw new ResumableUploadError();
    const sourcePath=join(`/proc/self/fd/${session.fd}`,'assembled'),atSource=await lstat(sourcePath);if(!atSource.isFile()||atSource.isSymbolicLink()||!privateStat(atSource)||atSource.dev!==sessionStat.dev||atSource.nlink!==1||atSource.size!==Number(row.size_bytes))throw new ResumableUploadError();
    const input=await open(sourcePath,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const inputStat=await input.stat();await mount(input,sourceIdentity);if(!inputStat.isFile()||!privateStat(inputStat)||inputStat.dev!==atSource.dev||inputStat.ino!==atSource.ino||inputStat.nlink!==1||inputStat.size!==Number(row.size_bytes))throw new ResumableUploadError();
     const destination=await open(targetRoot,flags);
     try{const destStat=await destination.stat();await mount(destination,targetIdentity);await checkGeneration(destination,generation?.root);if(!destStat.isDirectory()||destStat.dev!==targetBefore.dev||destStat.ino!==targetBefore.ino||publicationIdentity(target,destStat,targetIdentity)!==expectedRootIdentity)throw new ResumableUploadError();
      const base=`/proc/self/fd/${destination.fd}`,final=join(base,relativePath),temporary=join(base,`.publish-${row.id}.tmp`);let existing;
      try{existing=await lstat(final);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      if(existing){
       if(!existing.isFile()||existing.isSymbolicLink()||existing.dev!==destStat.dev||existing.size!==inputStat.size)throw new ResumableUploadError();
       if(existing.nlink===2){const tmp=await lstat(temporary);if(!tmp.isFile()||tmp.isSymbolicLink()||!privateStat(tmp)||tmp.dev!==existing.dev||tmp.ino!==existing.ino||tmp.nlink!==2)throw new ResumableUploadError();await unlink(temporary);await destination.sync();existing=await lstat(final);}
       if(existing.nlink!==1)throw new ResumableUploadError();try{await lstat(temporary);throw new ResumableUploadError();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
       const file=await open(final,constants.O_RDONLY|constants.O_NOFOLLOW);try{const first=await file.stat();await mount(file,targetIdentity);if(!first.isFile()||first.dev!==existing.dev||first.ino!==existing.ino||first.nlink!==1||first.size!==inputStat.size||await digest(file,first.size,signal)!==row.content_sha256)throw new ResumableUploadError();const last=await file.stat(),current=await lstat(final);if(current.isSymbolicLink()||current.dev!==first.dev||current.ino!==first.ino||last.size!==first.size||last.mtimeMs!==first.mtimeMs||last.ctimeMs!==first.ctimeMs)throw new ResumableUploadError();}finally{await file.close();}
      }else{
       try{const stale=await lstat(temporary);if(!stale.isFile()||stale.isSymbolicLink()||!privateStat(stale)||stale.dev!==destStat.dev||stale.nlink!==1)throw new ResumableUploadError();await unlink(temporary);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
       const output=await open(temporary,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);let verified=false;
       try{await mount(output,targetIdentity);const hash=createHash('sha256');for(let offset=0;offset<inputStat.size;){signal.throwIfAborted();const data=Buffer.alloc(Math.min(65536,inputStat.size-offset)),read=await input.read(data,0,data.length,offset);signal.throwIfAborted();if(!read.bytesRead)throw new ResumableUploadError();const value=data.subarray(0,read.bytesRead);hash.update(value);for(let written=0;written<value.length;){const result=await output.write(value,written,value.length-written,offset+written);signal.throwIfAborted();if(!result.bytesWritten)throw new ResumableUploadError();written+=result.bytesWritten;}offset+=value.length;}
        const inputEnd=await input.stat();if(inputEnd.size!==inputStat.size||inputEnd.mtimeMs!==inputStat.mtimeMs||inputEnd.ctimeMs!==inputStat.ctimeMs||hash.digest('hex')!==row.content_sha256)throw new ResumableUploadError();
        await output.sync();if(await digest(output,inputStat.size,signal)!==row.content_sha256)throw new ResumableUploadError();signal.throwIfAborted();
        const written=await output.stat(),tempEntry=await lstat(temporary);if(!written.isFile()||!privateStat(written)||written.nlink!==1||written.size!==inputStat.size||tempEntry.isSymbolicLink()||tempEntry.dev!==written.dev||tempEntry.ino!==written.ino)throw new ResumableUploadError();
        await link(temporary,final);await destination.sync();await unlink(temporary);await destination.sync();
        const finalEntry=await lstat(final),finalStat=await output.stat();if(finalEntry.isSymbolicLink()||finalEntry.dev!==written.dev||finalEntry.ino!==written.ino||finalStat.nlink!==1||finalStat.size!==written.size||finalStat.mtimeMs!==written.mtimeMs)throw new ResumableUploadError();
        if(await digest(output,finalStat.size,signal)!==row.content_sha256)throw new ResumableUploadError();
        const checked=await output.stat(),checkedEntry=await lstat(final);if(checkedEntry.isSymbolicLink()||checkedEntry.dev!==finalStat.dev||checkedEntry.ino!==finalStat.ino||checked.nlink!==1||checked.size!==finalStat.size||checked.mtimeMs!==finalStat.mtimeMs||checked.ctimeMs!==finalStat.ctimeMs)throw new ResumableUploadError();verified=true;
       }finally{
        try{if(!verified){const own=await output.stat();let removed=false;for(const name of [temporary,final]){let entry;try{entry=await lstat(name);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}if(entry.isFile()&&!entry.isSymbolicLink()&&entry.dev===own.dev&&entry.ino===own.ino){await unlink(name);removed=true;}}if(removed)await destination.sync();}}
        finally{await output.close();}
       }
      }
      const currentSource=await lstat(sourcePath),currentSession=await lstat(sessionPath),currentSourceRoot=await lstat(sourceRoot),currentTargetRoot=await lstat(targetRoot),sourceLatest=await this.verify(this.quarantine),targetLatest=await this.verify(target);
      await checkGeneration(source,generation?.quarantine);await checkGeneration(destination,generation?.root);
      if(currentSource.isSymbolicLink()||currentSource.dev!==inputStat.dev||currentSource.ino!==inputStat.ino||currentSession.isSymbolicLink()||currentSession.dev!==sessionStat.dev||currentSession.ino!==sessionStat.ino||currentSourceRoot.isSymbolicLink()||currentSourceRoot.dev!==sourceStat.dev||currentSourceRoot.ino!==sourceStat.ino||currentTargetRoot.isSymbolicLink()||currentTargetRoot.dev!==destStat.dev||currentTargetRoot.ino!==destStat.ino||sourceIdentity?.mountId!==sourceLatest?.mountId||targetIdentity?.mountId!==targetLatest?.mountId||publicationIdentity(target,destStat,targetLatest)!==expectedRootIdentity)throw new ResumableUploadError();
      await mount(source,sourceLatest);await mount(session,sourceLatest);await mount(input,sourceLatest);await mount(destination,targetLatest);signal.throwIfAborted();
     }finally{await destination.close();}
    }finally{await input.close();}
   }finally{await session.close();}
  }finally{await source.close();}
 }
}
