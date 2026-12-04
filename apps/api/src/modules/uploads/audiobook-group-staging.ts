import {isNativeUnion} from '../library/root-config.js';
import type {PublicationRequestGuard} from './publication-request-worker.js';
import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,mkdir,open,readFile,readdir,realpath,unlink,type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import type {LibraryRoot} from '../library/scanner.js';
import type {MountIdentity} from '../library/mount-verifier.js';
import type {GuardedMediaAdmission} from '../library/guarded-media-admission.js';
import {normalizedAudioExtension} from '../media/format-policy.js';
import type {AudiobookUploadManifestStore} from './audiobook-upload-manifest.js';
import {promoteAudiobookDirectory,samePublicationGenerations,type PromoteAudiobookDirectory,type MountGenerationProbe,type PersistedGeneration,type PublicationGenerations} from './mount-generation.js';
import {assertNoPendingPublication} from './publication-reservations.js';
import type {QuarantineRemover} from './quarantine-remover.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableUploadError,type UploadSession} from './resumable-session-store.js';
import {commitAudiobookUploadCatalog} from './audiobook-upload-catalog.js';
import {withSessionIoFence} from './session-io-fence.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail=()=>new ResumableUploadError();
const pathFor=(file:FileHandle)=>`/proc/self/fd/${file.fd}`;
const absent=(path:string)=>lstat(path).then(()=>false,(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return true;throw error;});
type CleanupReceipt=PersistedGeneration & {root_id:string;book_id:string;part_count:number;owner_profile_id:string|null;
 approved_by:string|null;directory_device:string|null;directory_inode:string|null;staging_cleaned_at:Date|null};
type CleanupPart={ordinal:number;relative_path:string;content_sha256:string;staging_session_id:string|null;
 staging_size:string|null;staging_chunks:number|null;media_item_id:string;chapter_id:string};
type Reserved=PersistedGeneration & {root_id:string;manifest_sha256:string;directory_device:string|null;directory_inode:string|null};

type Options={
 admission:GuardedMediaAdmission;manifests:Pick<AudiobookUploadManifestStore,'lockApprovedStagingPlan'>;
 target:LibraryRoot;quarantine:QuarantineRoot;verifyQuarantine:(root:QuarantineRoot)=>Promise<MountIdentity>;
 promoteDirectory?:PromoteAudiobookDirectory;
 generation:{probe:MountGenerationProbe;attest:()=>Promise<PublicationGenerations>};
};
function pathForPart(ordinal:number,session:UploadSession){
 const extension=normalizedAudioExtension(session.filename);
 if(!extension)throw fail();
 return `${String(ordinal).padStart(2,'0')}${extension}`;
}

/** Unwired group operator prerequisite. The durable reservation remains in
 * place after promotion until catalog commit/recovery is qualified. */
export class AudiobookGroupStaging {
 constructor(private readonly options:Options){if(isNativeUnion(options.target)||options.quarantine.identityMode!==undefined)throw fail();}
 private async withDirectory<T>(path:string,generation:string,work:(dir:FileHandle)=>Promise<T>):Promise<T>{
  const before=await lstat(path);
  if(!before.isDirectory()||before.isSymbolicLink()||before.uid!==process.getuid?.()||(before.mode&0o777)!==0o700)throw fail();
  const dir=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{
   const inside=await dir.stat();
   if(!inside.isDirectory()||inside.ino!==before.ino||inside.dev!==before.dev||inside.uid!==before.uid||(inside.mode&0o777)!==0o700||
    await this.options.generation.probe(dir)!==generation)throw fail();
   const result=await work(dir),latest=await lstat(path);
   if(!latest.isDirectory()||latest.ino!==inside.ino||latest.dev!==inside.dev||latest.uid!==inside.uid||(latest.mode&0o777)!==0o700||
    await this.options.generation.probe(dir)!==generation)throw fail();
   return result;
  }finally{await dir.close();}
 }
 private async target<T>(generation:PublicationGenerations,work:(root:FileHandle,hidden:FileHandle)=>Promise<T>) {
  if(isNativeUnion(this.options.target))throw fail();
  const target=this.options.target.canonicalPath;
  if(await realpath(target)!==target)throw fail();
  return this.withDirectory(target,generation.root,root=>
   this.withDirectory(join(pathFor(root),'.uploads'),generation.root,hidden=>work(root,hidden)));
 }
 private async completeFile(file:FileHandle,parent:FileHandle,session:Pick<UploadSession,'sizeBytes'|'contentHash'>,generation:string,write?:FileHandle){
  const mount=async(handle:FileHandle)=>(await readFile(`/proc/self/fdinfo/${handle.fd}`,'utf8')).match(/^mnt_id:\s*(\d+)$/m)?.[1];
  const pinned=await mount(parent),device=(await parent.stat()).dev,begin=await file.stat();
  const recheck=async()=>{if(!pinned||await mount(file)!==pinned||await this.options.generation.probe(parent)!==generation)throw fail();};
  await recheck();
  if(begin.dev!==device||!begin.isFile()||begin.uid!==process.getuid?.()||(begin.mode&0o777)!==0o600||begin.nlink!==1||begin.size!==session.sizeBytes)throw fail();
  const hash=createHash('sha256'),buffer=Buffer.alloc(65536);
  for(let offset=0;offset<session.sizeBytes;){
   const read=await file.read(buffer,0,Math.min(buffer.length,session.sizeBytes-offset),offset);
   if(!read.bytesRead)throw fail();
   const bytes=buffer.subarray(0,read.bytesRead);hash.update(bytes);
   if(write)for(let written=0;written<bytes.length;){
    const result=await write.write(bytes,written,bytes.length-written,offset+written);
    if(!result.bytesWritten)throw fail();
    written+=result.bytesWritten;
   }
   offset+=bytes.length;
  }
  const end=await file.stat();
  if(hash.digest('hex')!==session.contentHash||end.nlink!==1||end.size!==begin.size||end.ctimeMs!==begin.ctimeMs||end.mtimeMs!==begin.mtimeMs)throw fail();
  await recheck();
 }
 private async openAndVerify(path:string,parent:FileHandle,session:Pick<UploadSession,'sizeBytes'|'contentHash'>,generation:string,write?:FileHandle){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   await this.completeFile(file,parent,session,generation,write);
   const named=await lstat(path),opened=await file.stat();
   if(!named.isFile()||named.ino!==opened.ino||named.dev!==opened.dev)throw fail();
  }finally{await file.close();}
 }
 private async stagePart(directory:FileHandle,filename:string,session:UploadSession,generation:PublicationGenerations){
  const quarantine=this.options.quarantine;
  await withSessionIoFence(quarantine,session.id,this.options.verifyQuarantine,async()=>{
   if(await realpath(quarantine.canonicalPath)!==quarantine.canonicalPath)throw fail();
   await this.withDirectory(quarantine.canonicalPath,generation.quarantine,async root=>
    this.withDirectory(join(pathFor(root),session.id),generation.quarantine,async source=>{
     const assembled=join(pathFor(source),'assembled'),final=join(pathFor(directory),filename);
     if(!await absent(final)){
      await this.openAndVerify(assembled,source,session,generation.quarantine);
      await this.openAndVerify(final,directory,session,generation.root);
      return;
     }
     const tmp=join(pathFor(directory),`.copy-${randomUUID()}`);
     const output=await open(tmp,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
     try{
      await this.openAndVerify(assembled,source,session,generation.quarantine,output);
      await output.sync();
      await this.completeFile(output,directory,session,generation.root);
      const named=await lstat(tmp),actual=await output.stat();
      if(!named.isFile()||named.ino!==actual.ino||named.dev!==actual.dev)throw fail();
      await link(tmp,final);
     }finally{
      try{
       const named=await lstat(tmp),actual=await output.stat();
       if(!named.isFile()||named.ino!==actual.ino||named.dev!==actual.dev)throw fail();
       await unlink(tmp);
       await directory.sync();
      }finally{await output.close();}
     }
     await this.openAndVerify(final,directory,session,generation.root);
    }));
  });
 }
 /** The caller must have explicitly opted in to reclamation. Never touches publication bytes. */
 async cleanup(groupId:string,remover:Pick<QuarantineRemover,'remove'>){
  const {admission,target,generation}=this.options;
  if(process.platform!=='linux'||!process.getuid?.()||!uuid.test(groupId)||target.kind!=='audiobook')throw fail();
  return admission.run(async client=>{
   const mounted=await generation.attest();
   const check=async()=>{
    const latest=await generation.attest();
    if(latest.root!==mounted.root||latest.quarantine!==mounted.quarantine)throw fail();
   };
   const receipt=(await client.query<CleanupReceipt>(`SELECT * FROM audiobook_upload_group_catalog WHERE group_id=$1 FOR UPDATE`,[groupId])).rows[0];
   if(!receipt||receipt.root_id!==target.id||!samePublicationGenerations(receipt,mounted)||!receipt.owner_profile_id||
    !receipt.approved_by||receipt.directory_device===null||!receipt.directory_inode)throw fail();
   if(receipt.staging_cleaned_at)return {groupId,state:'already_cleaned' as const};
   await assertNoPendingPublication(client,target.id);
   const owner=receipt.owner_profile_id;
   const global=await client.query<{reserved_bytes:string;sessions:number}>('SELECT reserved_bytes,sessions FROM resumable_upload_budget WHERE singleton=true FOR UPDATE');
   const budget=await client.query<{reserved_bytes:string;sessions:number}>('SELECT reserved_bytes,sessions FROM resumable_upload_owner_budget WHERE owner_profile_id=$1 FOR UPDATE',[owner]);
   if(global.rowCount!==1||budget.rowCount!==1)throw fail();
   const parts=(await client.query<CleanupPart>(`SELECT ordinal,relative_path,content_sha256,staging_session_id,staging_size,staging_chunks,media_item_id,chapter_id
    FROM audiobook_upload_catalog_sources WHERE group_id=$1 AND book_id=$2 AND root_id=$3 ORDER BY ordinal FOR SHARE`,[groupId,receipt.book_id,target.id])).rows;
   if(parts.length!==receipt.part_count)throw fail();
   const staged:{id:string;chunks:number;name:string;sizeBytes:number;contentHash:string}[]=[];
   const prefix=`book-${groupId}/`;
   for(const [index,part] of parts.entries()){
    const size=Number(part.staging_size),name=part.relative_path.slice(prefix.length);
    if(part.ordinal!==index+1||!part.staging_session_id||!uuid.test(part.staging_session_id)||!part.staging_chunks||
     !Number.isSafeInteger(size)||size<1||!part.relative_path.startsWith(prefix)||!normalizedAudioExtension(name)||
     name!==String(part.ordinal).padStart(2,'0')+normalizedAudioExtension(name))throw fail();
    const session=await client.query(`SELECT 1 FROM resumable_upload_sessions s JOIN resumable_upload_reviews r ON r.session_id=s.id
     WHERE s.id=$1 AND s.owner_profile_id=$2 AND s.kind='audiobook' AND s.status='published_cleanup_pending'
      AND s.content_sha256=$3 AND s.size_bytes=$4 AND s.chunk_count=$5 AND s.assembly_reserved AND s.backup_confirmed_at IS NOT NULL
      AND r.owner_profile_id=$2 AND r.kind='audiobook' AND r.status='published' AND r.approved_by=$6
     FOR UPDATE OF s,r`,[part.staging_session_id,owner,part.content_sha256,size,part.staging_chunks,receipt.approved_by]);
    const catalog=await client.query(`SELECT 1 FROM source_files f JOIN media_items m ON f.media_item_id=m.id
     JOIN audiobook_chapter_sources c ON c.media_item_id=m.id
     JOIN audiobook_chapters ch ON ch.id=c.chapter_id AND ch.book_id=c.book_id
     WHERE f.root_id=$1 AND f.relative_path=$2 AND f.content_hash=$3 AND f.present
      AND m.id=$4 AND m.kind='audiobook' AND m.content_sha256=$3 AND m.availability='ready'
      AND c.book_id=$5 AND c.chapter_id=$6 AND c.segment_kind='whole_file' AND ch.sort_order=$7 FOR SHARE OF f,m,c,ch`,
     [target.id,part.relative_path,part.content_sha256,part.media_item_id,receipt.book_id,part.chapter_id,index]);
    if(session.rowCount!==1||catalog.rowCount!==1)throw fail();
    staged.push({id:part.staging_session_id,chunks:part.staging_chunks,name,sizeBytes:size,contentHash:part.content_sha256});
   }
   const bytes=staged.reduce((total,part)=>total+BigInt(part.sizeBytes)*2n,0n);
   if([global.rows[0]!,budget.rows[0]!].some(row=>BigInt(row.reserved_bytes)<bytes||row.sessions<staged.length))throw fail();
   const amount=bytes.toString(),ids=staged.map(part=>part.id);
   return this.target(mounted,async(root,hidden)=>{
    if(!await absent(join(pathFor(hidden),groupId)))throw fail();
    const path=join(pathFor(root),`book-${groupId}`);
    const verify=async(directory:FileHandle)=>{
     const info=await directory.stat({bigint:true});
     if(info.dev.toString()!==receipt.directory_device||info.ino.toString()!==receipt.directory_inode)throw fail();
     const names=(await readdir(pathFor(directory))).sort();
     if(names.length!==staged.length||staged.some((part,index)=>names[index]!==part.name))throw fail();
     for(const part of staged)await this.openAndVerify(join(pathFor(directory),part.name),directory,part,mounted.root);
     await check();
    };
    await this.withDirectory(path,mounted.root,verify);
    for(const part of staged){
     await check();
     await remover.remove(part.id,part.chunks,true);
    }
    await this.withDirectory(path,mounted.root,verify);
    await client.query('DELETE FROM resumable_upload_chunks WHERE session_id=ANY($1::uuid[])',[ids]);
    const deleted=await client.query("DELETE FROM resumable_upload_sessions WHERE id=ANY($1::uuid[]) AND status='published_cleanup_pending'",[ids]);
    const globalCut=await client.query('UPDATE resumable_upload_budget SET reserved_bytes=reserved_bytes-$1,sessions=sessions-$2 WHERE singleton AND reserved_bytes>=$1 AND sessions>=$2',[amount,ids.length]);
    const ownerCut=await client.query('UPDATE resumable_upload_owner_budget SET reserved_bytes=reserved_bytes-$2,sessions=sessions-$3 WHERE owner_profile_id=$1 AND reserved_bytes>=$2 AND sessions>=$3',[owner,amount,ids.length]);
    const stamped=await client.query('UPDATE audiobook_upload_group_catalog SET staging_cleaned_at=clock_timestamp() WHERE group_id=$1 AND staging_cleaned_at IS NULL',[groupId]);
    if(deleted.rowCount!==ids.length||globalCut.rowCount!==1||ownerCut.rowCount!==1||stamped.rowCount!==1)throw fail();
    await check();
    return {groupId,state:'staging_cleaned' as const};
   });
  });
 }
 async stage(groupId:string){return this.run(groupId,false,false);}
 // Internal only: promotion does not release the scanner gate or publish catalog rows.
 async promote(groupId:string){return this.run(groupId,true,false);}
 // Still unexposed: release, grouped upload lifecycle and cleanup are separate.
 async commitCatalog(groupId:string,guard?:PublicationRequestGuard){return this.run(groupId,true,true,guard);}
 private async run(groupId:string,promote:boolean,catalog:boolean,guard?:PublicationRequestGuard){
  if(process.platform!=='linux'||!process.getuid?.()||!uuid.test(groupId)||this.options.target.kind!=='audiobook')throw fail();
  const {target,manifests}=this.options;
  return this.options.admission.runPhases(async transaction=>{
   const generation=await this.options.generation.attest();
   const check=async()=>{
    const latest=await this.options.generation.attest();
    if(latest.root!==generation.root||latest.quarantine!==generation.quarantine)throw fail();
   };
   const reservation=(client:Parameters<AudiobookUploadManifestStore['lockApprovedStagingPlan']>[0])=>
    client.query<Reserved>('SELECT root_id,manifest_sha256,root_generation,quarantine_generation,directory_device,directory_inode FROM audiobook_upload_group_reservations WHERE group_id=$1 FOR UPDATE',[groupId]);
   const exact=(row:Reserved,manifest:string)=>row.root_id===target.id&&row.manifest_sha256===manifest&&samePublicationGenerations(row,generation);
   const visible=(root:FileHandle)=>join(pathFor(root),`book-${groupId}`);
   const committed=await transaction(async client=>{
    await guard?.authorize(client);
    if(catalog){
     const receipt=(await client.query<PersistedGeneration & {root_id:string;book_id:string;part_count:number}>(`SELECT root_id,book_id,part_count,root_generation,quarantine_generation
      FROM audiobook_upload_group_catalog WHERE group_id=$1`,[groupId])).rows[0];
     if(receipt){
      if(receipt.root_id!==target.id||!samePublicationGenerations(receipt,generation))throw fail();
      await check();
      return {groupId,state:'catalog_committed' as const,partCount:receipt.part_count,bookId:receipt.book_id};
     }
    }
    const plan=await manifests.lockApprovedStagingPlan(client,groupId);
    const prior=(await reservation(client)).rows[0];
    if(prior){if(!exact(prior,plan.manifestSha256))throw fail();return;}
    await assertNoPendingPublication(client,target.id);
    await this.target(generation,async(root,hidden)=>{
     if(!await absent(visible(root))||!await absent(join(pathFor(hidden),groupId)))throw fail();
    });
    await check();
    await client.query('INSERT INTO audiobook_upload_group_reservations(group_id,root_id,manifest_sha256,root_generation,quarantine_generation) VALUES($1,$2,$3,$4,$5)',
     [groupId,target.id,plan.manifestSha256,generation.root,generation.quarantine]);
   });
   if(committed)return committed;
   const staged=await transaction(async client=>{
    await guard?.authorize(client);
    await check();
    const plan=await manifests.lockApprovedStagingPlan(client,groupId),prior=(await reservation(client)).rows[0];
    if(!prior||!exact(prior,plan.manifestSha256))throw fail();
    if(prior.directory_inode!==null){
     if(!promote)throw fail();
     return {groupId,state:'private_staged' as const,partCount:plan.sessions.length};
    }
    return this.target(generation,async(root,hidden)=>{
     if(!await absent(visible(root)))throw fail();
     const path=join(pathFor(hidden),groupId);
     if(await absent(path)){await mkdir(path,{mode:0o700});await hidden.sync();}
     return this.withDirectory(path,generation.root,async directory=>{
      const parts=plan.sessions.map(({ordinal,session})=>({name:pathForPart(ordinal,session),session}));
      const names=parts.map(part=>part.name);
      if((await readdir(pathFor(directory))).some(name=>!names.includes(name)))throw fail();
      for(const part of parts)await this.stagePart(directory,part.name,part.session,generation);
      if((await readdir(pathFor(directory))).sort().join(',')!==[...names].sort().join(','))throw fail();
      await check();
      if(promote){
       await directory.sync();
       await hidden.sync();
       const identity=await directory.stat({bigint:true});
       await client.query('UPDATE audiobook_upload_group_reservations SET directory_device=$2,directory_inode=$3 WHERE group_id=$1',
        [groupId,identity.dev.toString(),identity.ino.toString()]);
      }
      return {groupId,state:'private_staged' as const,partCount:parts.length};
     });
    });
   });
   if(!promote)return staged;

   // Commit the inode intent before touching the visible path. If interrupted,
   // recover only the exact staged inode under the same durable v2 generation.
   return transaction(async client=>{
    const publish=async()=>{
    await check();
    const plan=await manifests.lockApprovedStagingPlan(client,groupId),prior=(await reservation(client)).rows[0];
    if(!prior||!exact(prior,plan.manifestSha256)||!prior.directory_inode||prior.directory_device===null)throw fail();
    const directoryDevice=prior.directory_device,directoryInode=prior.directory_inode;
    return this.target(generation,async(root,hidden)=>{
     const source=join(pathFor(hidden),groupId),destination=visible(root);
     const [sourceMissing,destinationMissing]=await Promise.all([absent(source),absent(destination)]);
     if(sourceMissing===destinationMissing)throw fail();
     const verify=async(directory:FileHandle)=>{
      const identity=await directory.stat({bigint:true});
      if(identity.ino.toString()!==prior.directory_inode||identity.dev.toString()!==prior.directory_device)throw fail();
      const names=plan.sessions.map(({ordinal,session})=>pathForPart(ordinal,session)).sort();
      const observed=(await readdir(pathFor(directory))).sort();
      if(observed.length!==names.length||observed.some((name,index)=>name!==names[index]))throw fail();
      for(const {ordinal,session} of plan.sessions){
       await this.openAndVerify(join(pathFor(directory),pathForPart(ordinal,session)),directory,session,generation.root);
      }
      await check();
     };
     if(!sourceMissing){
      let directory:FileHandle|undefined;
      try{
       await this.withDirectory(source,generation.root,async dir=>{
        await verify(dir);
        directory=await open(pathFor(dir),constants.O_RDONLY|constants.O_DIRECTORY);
       });
       if(!directory)throw fail();
       await (this.options.promoteDirectory??promoteAudiobookDirectory)(hidden,root,directory,groupId);
      }finally{await directory?.close();}
     }
     if(!await absent(source))throw fail();
     await this.withDirectory(destination,generation.root,verify);
     await root.sync();
     await hidden.sync();
     await check();
     if(catalog){
      const result=await commitAudiobookUploadCatalog(client,{groupId,rootId:target.id,manifest:plan.manifestSha256,approvedBy:plan.approvedBy,ownerId:plan.sessions[0]!.session.ownerId,
       directoryDevice,directoryInode,
       rootGeneration:generation.root,quarantineGeneration:generation.quarantine,
       parts:plan.sessions.map(({ordinal,session,prepared})=>({ordinal,relativePath:`book-${groupId}/${pathForPart(ordinal,session)}`,
        hash:session.contentHash,title:prepared.title,metadata:prepared.metadata,sessionId:session.id,sizeBytes:session.sizeBytes,chunkCount:session.chunkCount}))});
      await this.withDirectory(destination,generation.root,verify);
      return result;
     }
     return {groupId,state:'promoted_unpublished' as const,partCount:staged.partCount};
    });
    };
    return guard?guard.finalize(client,publish):publish();
   });
  });
 }
}
