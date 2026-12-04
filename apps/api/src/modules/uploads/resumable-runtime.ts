import {isNativeUnion,nativeLibraryRoots} from '../library/root-config.js';
import type {PublicationRequestGuard} from './publication-request-worker.js';
import {constants} from 'node:fs';
import {access,lstat,open,realpath} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Pool} from 'pg';
import {GuardedMediaAdmission} from '../library/guarded-media-admission.js';
import {LibraryMediaAdmission} from '../library/media-admission.js';
import {ScanAdmissionGate,scanMaintenanceTokenFromEnvironment} from '../library/scan-maintenance.js';
import {createLinuxMountVerifier} from '../library/mount-verifier.js';
import {parseMediaLibraryRoots,snapshotStorageIsSeparate} from '../media/media-config.js';
import {ResumableSessionStore} from './resumable-session-store.js';
import {ResumableChunkWriter,type QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableAssembler} from './resumable-assembler.js';
import {PendingReviewPreparer} from './pending-review-preparer.js';
import {readMountGeneration} from './mount-generation.js';
import {publicationRootIdentity} from './publication-root-attestation.js';
import {AudiobookGroupStaging} from './audiobook-group-staging.js';
import {AudiobookUploadManifestStore} from './audiobook-upload-manifest.js';
import {makePublishedCleanup} from './cleanup-published.js';
import type {LibraryRoot} from '../library/scanner.js';
import {ApprovedUploadPublisher} from './approved-upload-publisher.js';
import {PendingReviewQueue} from './pending-review-queue.js';
import {QuarantineRemover} from './quarantine-remover.js';
import {createResumableFinalizer} from './resumable-finalizer.js';

const unavailable=()=>new Error('Resumable upload runtime could not be admitted');
const MAX_CONFIG=64*1024;
const rootIdPattern=/^[a-z0-9][a-z0-9-]{0,63}$/;
const separateFrom=['MEDIA_UPLOAD_QUARANTINE_DIR','MEDIA_CONVERSION_CACHE_DIR','MEDIA_CONVERSION_SOCKET','MEDIA_VERIFIED_SNAPSHOT_DIR',
 'MEDIA_VERIFIED_CONVERSION_OUTPUT_DIR','MEDIA_VERIFIED_CONVERSION_SOCKET','MEDIA_VERIFIED_CONVERSION_SECRET_FILE'] as const;

export function resumableRuntimeEnabled(env:NodeJS.ProcessEnv):boolean {
 for(const value of [env.MEDIA_RESUMABLE_UPLOAD_STATUS_ENABLED,env.MEDIA_RESUMABLE_UPLOAD_CREATE_ENABLED]){
  if(value!==undefined&&value!=='false')throw Error('Unsupported partial resumable upload configuration');
 }
 const enabled=env.MEDIA_RESUMABLE_UPLOAD_RUNTIME_ENABLED,decisions=env.MEDIA_RESUMABLE_UPLOAD_REVIEW_DECISIONS_ENABLED;
 const fence=env.MEDIA_RESUMABLE_UPLOAD_SHARED_FENCE_ENABLED;
 if(fence!==undefined&&fence!=='false'&&(fence!=='true'||enabled!=='true'))throw unavailable();
 const publication=env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ENABLED,target=env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ROOT_ID;
 if(publication==='true'){
  if(enabled!=='true'||fence!=='true'||!target||!rootIdPattern.test(target)||target===env.MEDIA_UPLOAD_APPROVED_ROOT_ID)throw unavailable();
 }else if((publication!==undefined&&publication!=='false')||target!==undefined)throw unavailable();
 const cleanup=env.MEDIA_RESUMABLE_UPLOAD_PUBLISHED_CLEANUP_ENABLED;
 if(cleanup!==undefined&&cleanup!=='false'&&(cleanup!=='true'||publication!=='true'))throw unavailable();
 const publicationQueue=env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_QUEUE_ENABLED;
 if(publicationQueue!==undefined&&publicationQueue!=='false'&&(publicationQueue!=='true'||enabled!=='true'))throw unavailable();
 const groups=env.MEDIA_RESUMABLE_AUDIOBOOK_GROUPS_ENABLED;
 if(groups!==undefined&&groups!=='false'&&(groups!=='true'||enabled!=='true'))throw unavailable();
 if(decisions!==undefined&&decisions!=='false'&&(decisions!=='true'||enabled!=='true'))throw unavailable();
 if(enabled===undefined||enabled==='false')return false;
 if(enabled!=='true')throw unavailable();
 return true;
}
async function readProtected(path:string|undefined):Promise<Buffer>{
 if(!path||!isAbsolute(path)||resolve(path)!==path||await realpath(path)!==path)throw unavailable();
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const before=await file.stat();
  if(!before.isFile()||before.uid!==0||before.nlink!==1||(before.mode&0o022)||before.size<1||before.size>MAX_CONFIG)throw unavailable();
  const buffer=Buffer.alloc(before.size+1),{bytesRead}=await file.read(buffer,0,buffer.length,0);
  const after=await file.stat(),named=await lstat(path);
  if(bytesRead!==before.size||after.size!==before.size||after.ctimeMs!==before.ctimeMs||after.mtimeMs!==before.mtimeMs
   ||!named.isFile()||named.dev!==before.dev||named.ino!==before.ino)throw unavailable();
  return buffer.subarray(0,bytesRead);
 }finally{await file.close();}
}
function parseQuarantine(raw:Buffer):QuarantineRoot{
 const q=JSON.parse(raw.toString('utf8'));
 if(!q||typeof q!=='object'||Array.isArray(q)||Object.keys(q).sort().join(',')!=='canonicalPath,expectedFilesystemUuid,id,kind,mountPath,purpose'
  ||q.purpose!=='quarantine'||!parseMediaLibraryRoots(Buffer.from(JSON.stringify([{...q,purpose:'library'}]))))throw unavailable();
 return q;
}
async function privateDirectory(path:string){
 const info=await lstat(path);
 if(await realpath(path)!==path||!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077))throw unavailable();
 return info;
}

export function audiobookPublicationOperatorEnabled(env:NodeJS.ProcessEnv):boolean{
 if(env.MEDIA_RESUMABLE_AUDIOBOOK_PUBLICATION_ENABLED!=='true')return false;
 const target=env.MEDIA_RESUMABLE_AUDIOBOOK_PUBLICATION_ROOT_ID;
 if(!resumableRuntimeEnabled(env)||env.MEDIA_RESUMABLE_UPLOAD_SHARED_FENCE_ENABLED!=='true'||
  env.MEDIA_RESUMABLE_AUDIOBOOK_GROUPS_ENABLED!=='true'||!target||!rootIdPattern.test(target)||
  target===env.MEDIA_UPLOAD_APPROVED_ROOT_ID||target===env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ROOT_ID)throw unavailable();
 return true;
}

export async function openResumableRuntime(database:Pool,env:NodeJS.ProcessEnv,operator?:'audiobook-publication'|'audiobook-cleanup'){
 try{
  const scanAdmissionGate=new ScanAdmissionGate(scanMaintenanceTokenFromEnvironment(env));
  if(!resumableRuntimeEnabled(env)||process.platform!=='linux'||!process.getuid?.())throw unavailable();
  const [libraries,quarantine,attestation]=await Promise.all([
   readProtected(env.MEDIA_LIBRARY_ROOTS_FILE).then(parseMediaLibraryRoots),
   readProtected(env.MEDIA_RESUMABLE_UPLOAD_QUARANTINE_FILE).then(parseQuarantine),
   readProtected(env.MEDIA_MOUNT_ATTESTATION_FILE).then(bytes=>JSON.parse(bytes.toString('utf8')) as unknown),
  ]);
  if(!libraries?.length||libraries.some(root=>root.id===quarantine.id))throw unavailable();
  const configuredOtherPaths=[
   ...separateFrom.map(key=>env[key]),
   // The root descriptor is not storage. Compare the offline signer against
   // the opened descriptor's actual quarantine path and publication target.
   ...(env.MEDIA_OFFLINE_AUDIOBOOKS_ENABLED==='true'?[env.MEDIA_OFFLINE_AUDIOBOOK_SIGNER_FILE]:[]),
  ].filter((path):path is string=>path!==undefined);
  const excluded=[...libraries.flatMap(nativeLibraryRoots).map(root=>root.canonicalPath),...configuredOtherPaths];
  if(excluded.some(path=>!isAbsolute(path)||resolve(path)!==path))throw unavailable();
  const canonical=await Promise.all(excluded.map(path=>realpath(path).catch(error=>{
   if((error as NodeJS.ErrnoException).code==='ENOENT')return path;
   throw error;
  })));
  const roots=[...libraries.flatMap(nativeLibraryRoots),quarantine];
  if(!snapshotStorageIsSeparate(quarantine.canonicalPath,[...excluded,...canonical])
   ||roots.some(root=>resolve(root.canonicalPath)!==root.canonicalPath||resolve(root.mountPath)!==root.mountPath))throw unavailable();
  if(!attestation||typeof attestation!=='object'||!('schemaVersion' in attestation)||attestation.schemaVersion!==1)throw unavailable();
  const qstat=await privateDirectory(quarantine.canonicalPath);
  const verify=createLinuxMountVerifier({readAttestation:async()=>attestation});
  for(const library of libraries.flatMap(nativeLibraryRoots)){
   const info=await lstat(library.canonicalPath);
   if(!info.isDirectory()||await realpath(library.canonicalPath)!==library.canonicalPath||
    (info.dev===qstat.dev&&info.ino===qstat.ino))throw unavailable();
   await verify(library);
  }
  const identity=await verify({...quarantine,purpose:'library'});
  await promisify(execFile)('/usr/bin/flock',['--version'],{timeout:2000,maxBuffer:4096});
  const verifyMount=async(root:QuarantineRoot)=>{
   const latest=await privateDirectory(root.canonicalPath),mount=await verify({...root,purpose:'library'});
   if(latest.dev!==qstat.dev||latest.ino!==qstat.ino||mount.mountId!==identity.mountId)throw unavailable();
   return mount;
  };
  const sharedMediaAdmission=env.MEDIA_RESUMABLE_UPLOAD_SHARED_FENCE_ENABLED==='true'?
   new GuardedMediaAdmission(scanAdmissionGate.fence(new LibraryMediaAdmission(database)),quarantine,verifyMount):undefined;
  const audiobookOperator=operator!==undefined;
  if(operator==='audiobook-cleanup'&&env.MEDIA_RESUMABLE_AUDIOBOOK_CLEANUP_ENABLED!=='true')throw unavailable();
  const enabled=audiobookOperator?audiobookPublicationOperatorEnabled(env):env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ENABLED==='true';
  const rootId=audiobookOperator?env.MEDIA_RESUMABLE_AUDIOBOOK_PUBLICATION_ROOT_ID:env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ROOT_ID;
  const target=enabled?libraries.find(root=>root.id===rootId):undefined;
  let cleanupPublishedResumableUpload:ReturnType<typeof makePublishedCleanup>|undefined;
  let publishApprovedResumableUpload:((sessionId:string,guard?:PublicationRequestGuard)=>ReturnType<ApprovedUploadPublisher['publish']>)|undefined;
  let cleanupPublishedAudiobookGroup:((id:string)=>ReturnType<AudiobookGroupStaging['cleanup']>)|undefined;
  let publishApprovedAudiobookGroup:((id:string,guard?:PublicationRequestGuard)=>ReturnType<AudiobookGroupStaging['commitCatalog']>)|undefined;
  const store=new ResumableSessionStore(database);
  const audiobookUploadGroups=env.MEDIA_RESUMABLE_AUDIOBOOK_GROUPS_ENABLED==='true'?new AudiobookUploadManifestStore(database,store):undefined;
  if(enabled){
   if(!sharedMediaAdmission||!target||isNativeUnion(target)||target.kind!==(audiobookOperator?'audiobook':'track')||!snapshotStorageIsSeparate(target.canonicalPath,[
    quarantine.canonicalPath,...libraries.filter(root=>root.id!==target.id).flatMap(nativeLibraryRoots).map(root=>root.canonicalPath),
    ...configuredOtherPaths,...canonical.slice(libraries.flatMap(nativeLibraryRoots).length),
   ]))throw unavailable();
   const privateTarget=async()=>{
    const info=await privateDirectory(target.canonicalPath);
    if((info.mode&0o777)!==0o700)throw unavailable();
    await access(target.canonicalPath,constants.W_OK);
    return info;
   };
   const state=await privateTarget(),targetMount=await verify(target);
   const verifyTarget=async(root:LibraryRoot)=>{
    if(isNativeUnion(root)||root.id!==target.id||root.canonicalPath!==target.canonicalPath)throw unavailable();
    const latest=await privateTarget(),mount=await verify(root);
    if(latest.dev!==state.dev||latest.ino!==state.ino||mount.mountId!==targetMount.mountId)throw unavailable();
    return mount;
   };
   const sample=async()=>{
    const [root,staging]=await Promise.all([
     publicationRootIdentity(target,verifyTarget,undefined,readMountGeneration),
     publicationRootIdentity({...quarantine,purpose:'library'},()=>verifyMount(quarantine),undefined,readMountGeneration),
    ]);
    if(!root.generation||!staging.generation)throw unavailable();
    return {root:root.generation,quarantine:staging.generation};
   };
   const pinned=await sample();
   const generation={
    probe:readMountGeneration,
    attest:async()=>{
     const latest=await sample();
     if(latest.root!==pinned.root||latest.quarantine!==pinned.quarantine)throw unavailable();
     return latest;
    },
   };
   if(audiobookOperator){
    if(!audiobookUploadGroups)throw unavailable();
    // Hidden staging must be provisioned before admission; it is never created by the operator command.
    const hidden=target.canonicalPath+'/.uploads';
    if(((await privateDirectory(hidden)).mode&0o777)!==0o700)throw unavailable();
    const books=new AudiobookGroupStaging({admission:sharedMediaAdmission,manifests:audiobookUploadGroups,target,quarantine,verifyQuarantine:verifyMount,generation});
    if(operator==='audiobook-cleanup'){
     const remover=new QuarantineRemover({quarantineRoot:quarantine,libraryRoots:libraries,verifyMount});
     cleanupPublishedAudiobookGroup=id=>books.cleanup(id,remover);
    }else publishApprovedAudiobookGroup=(id,guard)=>books.commitCatalog(id,guard);
   }else{
    const publisher=new ApprovedUploadPublisher({
     database,admission:sharedMediaAdmission,quarantineRoot:quarantine,libraryRoots:[target],
     verifyMount:root=>root.purpose==='quarantine'?verifyMount(root):verifyTarget(root),generation,
    });
    publishApprovedResumableUpload=(sessionId,guard)=>publisher.publish(sessionId,target.id,guard);
    if(env.MEDIA_RESUMABLE_UPLOAD_PUBLISHED_CLEANUP_ENABLED==='true'){
     const remover=new QuarantineRemover({quarantineRoot:quarantine,libraryRoots:libraries,verifyMount});
     cleanupPublishedResumableUpload=makePublishedCleanup({admission:sharedMediaAdmission,target,verify:verifyTarget,remover,generation});
    }
   }
  }
  const dependencies={store,quarantineRoot:quarantine,libraryRoots:libraries,verifyMount};
  const preparer=new PendingReviewPreparer(dependencies);
  const remover=env.MEDIA_RESUMABLE_UPLOAD_REVIEW_DECISIONS_ENABLED==='true'?new QuarantineRemover(dependencies):undefined;
  return {
   scanAdmissionGate,sharedMediaAdmission,publishApprovedResumableUpload,cleanupPublishedResumableUpload,publishApprovedAudiobookGroup,cleanupPublishedAudiobookGroup,
   pendingReviewQueue:new PendingReviewQueue(database),
   approvedPublicationQueue:env.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_QUEUE_ENABLED==='true'?new PendingReviewQueue(database):undefined,
   audiobookUploadGroups,
   audiobookUploadGroupDecision:audiobookUploadGroups&&remover?{
    listPending:(actor:string)=>audiobookUploadGroups.listPending(actor),
    decide:(actor:string,id:string,input:{decision:'approve'|'reject';manifestSha256:string})=>audiobookUploadGroups.decide(actor,id,input,session=>preparer.validateGroupedAssembly(session)),
   }:undefined,
   pendingReviewDecisions:remover?{
    approve:(sessionId:string,adminId:string)=>preparer.approve(sessionId,adminId),
    reject:(sessionId:string,adminId:string)=>store.rejectReview(sessionId,adminId,(id,count,reserved)=>remover.remove(id,count,reserved)),
   }:undefined,
   resumableUploadStatus:store,resumableUploadCreate:store,
   resumableChunkWriter:new ResumableChunkWriter(dependencies),
   resumableUploadFinalizer:createResumableFinalizer({store,assembler:new ResumableAssembler(dependencies),preparer}),
  };
 }catch{throw unavailable();}
}
