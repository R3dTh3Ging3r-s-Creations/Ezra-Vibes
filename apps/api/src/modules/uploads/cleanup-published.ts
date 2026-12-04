import {isNativeUnion,type NativeLibraryRoot} from '../library/root-config.js';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {GuardedMediaAdmission} from '../library/guarded-media-admission.js';
import type {MountIdentity} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {normalizedAudioExtension} from '../media/format-policy.js';
import {samePublicationGenerations,type MountGenerationProbe,type PersistedGeneration,type PublicationGenerations} from './mount-generation.js';
import {publicationIdentity,publicationRootIdentity} from './publication-root-attestation.js';
import type {QuarantineRemover} from './quarantine-remover.js';
import {ResumableUploadError} from './resumable-session-store.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail=()=>new ResumableUploadError();
type Journal=PersistedGeneration & {media_item_id:string;owner_profile_id:string;root_id:string;relative_path:string;content_sha256:string;approved_by:string;kind:string};
type Session={owner_profile_id:string;size_bytes:string;chunk_count:number;assembly_reserved:boolean;status:string;content_sha256:string;kind:string;filename:string};
type Verify=(root:NativeLibraryRoot)=>Promise<MountIdentity>;

async function verifyCatalogBytes(root:LibraryRoot,path:string,size:number,expectedHash:string,verify:Verify,probe:MountGenerationProbe,expectedGeneration:string){
 const initial=await publicationRootIdentity(root,verify,path,probe);
 if(initial.absent||initial.generation!==expectedGeneration)throw fail();
 if(isNativeUnion(root))throw new ResumableUploadError('invalid');
 const directory=await open(root.canonicalPath,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  const mount=await verify(root),dir=await directory.stat();
  if(publicationIdentity(root,dir,mount)!==initial.identity||await probe(directory)!==expectedGeneration)throw fail();
  const name=join(`/proc/self/fd/${directory.fd}`,path);
  const file=await open(name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   const first=await file.stat(),mounted=await readFile(`/proc/self/fdinfo/${file.fd}`,'utf8');
   if(!first.isFile()||first.dev!==dir.dev||first.nlink!==1||first.size!==size||mounted.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==mount.mountId)throw fail();
   const hash=createHash('sha256'),chunk=Buffer.alloc(65536);
   for(let offset=0;offset<size;){
    const read=await file.read(chunk,0,Math.min(chunk.length,size-offset),offset);
    if(!read.bytesRead)throw fail();
    hash.update(chunk.subarray(0,read.bytesRead));offset+=read.bytesRead;
   }
   const last=await file.stat(),entry=await lstat(name),latest=await publicationRootIdentity(root,verify,path,probe);
   if(hash.digest('hex')!==expectedHash||!entry.isFile()||entry.ino!==first.ino||entry.dev!==first.dev||
    last.nlink!==1||last.size!==first.size||last.mtimeMs!==first.mtimeMs||last.ctimeMs!==first.ctimeMs||latest.absent||latest.identity!==initial.identity||latest.generation!==expectedGeneration||await probe(directory)!==expectedGeneration)throw fail();
  }finally{await file.close();}
 }finally{await directory.close();}
}

/** Release only the known staging of an intact, committed catalog publication. */
export function makePublishedCleanup(options:{admission:GuardedMediaAdmission;target:LibraryRoot;verify:Verify;remover:Pick<QuarantineRemover,'remove'>;generation:{attest:()=>Promise<PublicationGenerations>;probe:MountGenerationProbe}}){
 return async(sessionId:string)=>{
  if(!uuid.test(sessionId))throw fail();
  return options.admission.run(async client=>{
   const generation=await options.generation.attest();
   const check=async()=>{
    const current=await options.generation.attest();
    if(current.root!==generation.root||current.quarantine!==generation.quarantine)throw fail();
   };
   const journal=(await client.query<Journal>('SELECT * FROM resumable_upload_publications WHERE session_id=$1 FOR SHARE',[sessionId])).rows[0];
   if(!journal||journal.kind!=='track'||journal.root_id!==options.target.id||!samePublicationGenerations(journal,generation))throw fail();
   if((await client.query('SELECT 1 FROM resumable_upload_publication_reservations WHERE session_id=$1 OR (root_id=$2 AND relative_path=$3) LIMIT 1',[sessionId,journal.root_id,journal.relative_path])).rowCount!==0)throw fail();
   const lookup=(await client.query<{owner_profile_id:string}>('SELECT owner_profile_id FROM resumable_upload_sessions WHERE id=$1',[sessionId])).rows[0];
   if(!lookup)return {reviewId:sessionId,state:'already_cleaned' as const};
   if(lookup.owner_profile_id!==journal.owner_profile_id)throw fail();
   const global=await client.query('SELECT singleton FROM resumable_upload_budget WHERE singleton=true FOR UPDATE');
   const ownerBudget=await client.query('SELECT owner_profile_id FROM resumable_upload_owner_budget WHERE owner_profile_id=$1 FOR UPDATE',[lookup.owner_profile_id]);
   if(global.rowCount!==1||ownerBudget.rowCount!==1)throw fail();
   const session=(await client.query<Session>('SELECT * FROM resumable_upload_sessions WHERE id=$1 FOR UPDATE',[sessionId])).rows[0];
   if(!session||session.status!=='published_cleanup_pending'||!session.assembly_reserved||session.owner_profile_id!==journal.owner_profile_id||
    session.content_sha256!==journal.content_sha256||session.kind!==journal.kind||journal.relative_path!==sessionId+normalizedAudioExtension(session.filename))throw fail();
   const review=await client.query("SELECT 1 FROM resumable_upload_reviews WHERE session_id=$1 AND owner_profile_id=$2 AND approved_by=$3 AND kind=$4 AND status='published' FOR SHARE",[sessionId,session.owner_profile_id,journal.approved_by,journal.kind]);
   const catalog=await client.query(`SELECT 1 FROM source_files s JOIN media_items m ON m.id=s.media_item_id WHERE s.root_id=$1 AND s.relative_path=$2 AND s.content_hash=$3
    AND s.present=true AND m.id=$4 AND m.content_sha256=$3 AND m.kind=$5 AND m.availability='ready' FOR SHARE OF s,m`,[journal.root_id,journal.relative_path,journal.content_sha256,journal.media_item_id,journal.kind]);
   const size=Number(session.size_bytes);
   if(review.rowCount!==1||catalog.rowCount!==1||!Number.isSafeInteger(size)||size<1)throw fail();
   await verifyCatalogBytes(options.target,journal.relative_path,size,journal.content_sha256,options.verify,options.generation.probe,generation.root);
   await check();
   await options.remover.remove(sessionId,session.chunk_count,true);
   await check();
   await client.query('DELETE FROM resumable_upload_chunks WHERE session_id=$1',[sessionId]);
   const deleted=await client.query("DELETE FROM resumable_upload_sessions WHERE id=$1 AND status='published_cleanup_pending'",[sessionId]);
   const bytes=(BigInt(session.size_bytes)*2n).toString();
   const a=await client.query('UPDATE resumable_upload_budget SET reserved_bytes=reserved_bytes-$1,sessions=sessions-1 WHERE singleton=true AND reserved_bytes>=$1 AND sessions>0',[bytes]);
   const b=await client.query('UPDATE resumable_upload_owner_budget SET reserved_bytes=reserved_bytes-$2,sessions=sessions-1 WHERE owner_profile_id=$1 AND reserved_bytes>=$2 AND sessions>0',[session.owner_profile_id,bytes]);
   if(deleted.rowCount!==1||a.rowCount!==1||b.rowCount!==1)throw fail();
   await check();
   return {reviewId:sessionId,state:'staging_cleaned' as const};
  });
 };
}
