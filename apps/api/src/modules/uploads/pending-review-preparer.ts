import {nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {verifyLinuxMount,type MountIdentity} from '../library/mount-verifier.js';
import {readMetadata,type MetadataReader,type ReadMetadataResult} from '../library/metadata-reader.js';
import type {LibraryRoot} from '../library/scanner.js';
import {containerMatchesExtension,normalizedAudioExtension} from '../media/format-policy.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableSessionStore,ResumableUploadError,type UploadSession} from './resumable-session-store.js';
import {withSessionIoFence} from './session-io-fence.js';
const within=(parent:string,child:string)=>{const value=relative(resolve(parent),resolve(child));return value===''||value!=='..'&&!value.startsWith('..'+sep)&&!isAbsolute(value);};
const privateStat=(info:{uid:number;mode:number})=>info.uid===process.getuid?.()&&(info.mode&0o077)===0;
async function mount(file:FileHandle,identity:MountIdentity|void){if(!identity)return;const info=await readFile(`/proc/self/fdinfo/${file.fd}`,'utf8');if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();}
async function digest(file:FileHandle,size:number):Promise<string>{const hash=createHash('sha256');for(let offset=0;offset<size;){const data=Buffer.alloc(Math.min(65536,size-offset)),read=await file.read(data,0,data.length,offset);if(!read.bytesRead)throw new ResumableUploadError();hash.update(data.subarray(0,read.bytesRead));offset+=read.bytesRead;}return hash.digest('hex');}

/** Internal only. Validation creates an unapproved pending record, never a
 * catalog item. Approval must rehash the bytes actually copied. */
export class PendingReviewPreparer {
 private readonly root:QuarantineRoot;private readonly libraries:NativeLibraryRoot[];private readonly verifyMount:(root:QuarantineRoot)=>Promise<MountIdentity|void>;
 constructor(private readonly options:{store:ResumableSessionStore;quarantineRoot:QuarantineRoot;libraryRoots:readonly LibraryRoot[];verifyMount?:(root:QuarantineRoot)=>Promise<MountIdentity|void>;metadataReader?:MetadataReader}){
  this.root={...options.quarantineRoot};this.libraries=options.libraryRoots.flatMap(nativeLibraryRoots).map(value=>({...value}));this.verifyMount=options.verifyMount??(root=>verifyLinuxMount({...root,purpose:'library'}));
  if(this.root.identityMode!==undefined||this.root.purpose!=='quarantine'||!this.libraries.length||this.libraries.some(root=>root.purpose!=='library')||!isAbsolute(this.root.canonicalPath)||!isAbsolute(this.root.mountPath)||!this.root.expectedFilesystemUuid||!within(this.root.mountPath,this.root.canonicalPath)||this.libraries.some(root=>within(root.canonicalPath,this.root.canonicalPath)||within(this.root.canonicalPath,root.canonicalPath)))throw new ResumableUploadError('invalid');
 }
 async prepare(sessionId:string,ownerId:string):Promise<{reviewId:string;state:'pending'}>{
  if(process.platform!=='linux')throw new ResumableUploadError('invalid');
  return this.options.store.stageReview(sessionId,ownerId,session=>this.inspect(session));
 }
 /** Internal only: a pending reply alone does not verify the receiver still has the bytes. */
 async attestPendingTrack(ownerId:string,requestId:string,contentHash:string){
  if(process.platform!=='linux')throw new ResumableUploadError('invalid');
  return this.options.store.attestPendingTrack(ownerId,requestId,contentHash,session=>this.inspect(session));
 }
 /** Private admin intent; later publication must hash the actual copy again. */
 async approve(sessionId:string,adminId:string):Promise<{reviewId:string;state:'approved_unpublished'}>{
  if(process.platform!=='linux')throw new ResumableUploadError('invalid');
  return this.options.store.approveReview(sessionId,adminId,async session=>{await this.inspect(session);});
 }
 async validateGroupedAssembly(session:UploadSession):Promise<void>{
  if(process.platform!=='linux'||session.kind!=='audiobook'||session.status!=='pending_review')throw new ResumableUploadError('invalid');
  await this.inspect(session);
 }
 private async inspect(session:UploadSession):Promise<ReadMetadataResult>{
  return withSessionIoFence(this.root,session.id,this.verifyMount,async()=>{
   const rootPath=resolve(this.root.canonicalPath),identity=await this.verifyMount(this.root);
   if(await realpath(rootPath).catch(()=>null)!==rootPath)throw new ResumableUploadError();
   for(const library of this.libraries){const actual=await realpath(library.canonicalPath).catch(()=>resolve(library.canonicalPath));if(within(actual,rootPath)||within(rootPath,actual))throw new ResumableUploadError();}
   const before=await lstat(rootPath);if(!before.isDirectory()||before.isSymbolicLink()||!privateStat(before))throw new ResumableUploadError();
   const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW,root=await open(rootPath,flags);
   try{
    const rootStat=await root.stat();await mount(root,identity);if(!rootStat.isDirectory()||!privateStat(rootStat)||rootStat.dev!==before.dev||rootStat.ino!==before.ino)throw new ResumableUploadError();
    const sessionPath=join(`/proc/self/fd/${root.fd}`,session.id),entry=await lstat(sessionPath);if(!entry.isDirectory()||entry.isSymbolicLink()||!privateStat(entry)||entry.dev!==rootStat.dev)throw new ResumableUploadError();
    const dir=await open(sessionPath,flags);
    try{
     const stat=await dir.stat();await mount(dir,identity);if(!stat.isDirectory()||!privateStat(stat)||stat.dev!==entry.dev||stat.ino!==entry.ino)throw new ResumableUploadError();
     const path=join(`/proc/self/fd/${dir.fd}`,'assembled'),atPath=await lstat(path);if(!atPath.isFile()||atPath.isSymbolicLink()||!privateStat(atPath)||atPath.dev!==stat.dev||atPath.nlink!==1||atPath.size!==session.sizeBytes)throw new ResumableUploadError();
     const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
     try{
      const first=await file.stat();await mount(file,identity);if(!first.isFile()||!privateStat(first)||first.dev!==atPath.dev||first.ino!==atPath.ino||first.nlink!==1||first.size!==session.sizeBytes||await digest(file,first.size)!==session.contentHash)throw new ResumableUploadError();
      const result=await (this.options.metadataReader??readMetadata)(file,first.size,5*60_000),container=typeof result.metadata==='object'&&result.metadata!==null&&!Array.isArray(result.metadata)&&typeof result.metadata.container==='string'?result.metadata.container:'',extension=normalizedAudioExtension(session.filename);
      if(!extension||!containerMatchesExtension(extension,container)||await digest(file,first.size)!==session.contentHash)throw new ResumableUploadError();
      const end=await file.stat(),current=await lstat(path),currentSession=await lstat(sessionPath),currentRoot=await lstat(rootPath),latest=await this.verifyMount(this.root);
      if(!current.isFile()||current.isSymbolicLink()||!privateStat(current)||current.nlink!==1||current.dev!==first.dev||current.ino!==first.ino||end.size!==first.size||end.mtimeMs!==first.mtimeMs||end.ctimeMs!==first.ctimeMs||currentSession.isSymbolicLink()||!privateStat(currentSession)||currentSession.dev!==stat.dev||currentSession.ino!==stat.ino||currentRoot.isSymbolicLink()||!privateStat(currentRoot)||currentRoot.dev!==rootStat.dev||currentRoot.ino!==rootStat.ino||identity?.mountId!==latest?.mountId)throw new ResumableUploadError();
      await mount(root,latest);await mount(dir,latest);await mount(file,latest);return result;
     }finally{await file.close();}
    }finally{await dir.close();}
   }finally{await root.close();}
  });
 }
}
