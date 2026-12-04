import {nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,mkdir,open,readFile,realpath,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {verifyLinuxMount,type MountIdentity} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {ResumableSessionStore,ResumableUploadError} from './resumable-session-store.js';
import {withSessionIoFence} from './session-io-fence.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxChunk=4*1024*1024;
export type QuarantineRoot=Omit<NativeLibraryRoot,'purpose'>&{purpose:'quarantine'};
const within=(parent:string,child:string)=>{const path=relative(resolve(parent),resolve(child));return path===''||path!=='..'&&!path.startsWith('..'+sep)&&!isAbsolute(path);};
async function descriptorMount(handle:FileHandle,identity:MountIdentity|void){
 if(!identity||process.platform!=='linux')return;
 const info=await readFile(`/proc/self/fdinfo/${handle.fd}`,'utf8');
 if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();
}
const child=(handle:FileHandle,fallback:string,name:string)=>process.platform==='linux'?join(`/proc/self/fd/${handle.fd}`,name):join(fallback,name);

/** Private staging primitive only. Its root must be operator-configured and
 * pinned separately from every media root; it has no request or approval
 * integration. A durable chunk never makes a catalog item playable. */
export class ResumableChunkWriter {
 private readonly root:QuarantineRoot;private readonly libraries:NativeLibraryRoot[];
 private readonly verify:(root:QuarantineRoot)=>Promise<MountIdentity|void>;
 constructor(private readonly options:{store:ResumableSessionStore;quarantineRoot:QuarantineRoot;libraryRoots:readonly LibraryRoot[];verifyMount?:(root:QuarantineRoot)=>Promise<MountIdentity|void>}){
  this.root={...options.quarantineRoot};this.libraries=options.libraryRoots.flatMap(nativeLibraryRoots).map(root=>({...root}));
  // The shared mount verifier only inspects mount identity; adapt its library
  // shape without treating quarantine as a scannable library configuration.
  this.verify=options.verifyMount??(root=>verifyLinuxMount({...root,purpose:'library'}));
  if(this.root.identityMode!==undefined||this.root.purpose!=='quarantine'||!this.libraries.length||this.libraries.some(root=>root.purpose!=='library')||!isAbsolute(this.root.canonicalPath)||!isAbsolute(this.root.mountPath)||!this.root.expectedFilesystemUuid||!within(this.root.mountPath,this.root.canonicalPath)||this.libraries.some(root=>within(root.canonicalPath,this.root.canonicalPath)||within(this.root.canonicalPath,root.canonicalPath)))throw new ResumableUploadError('invalid');
 }
 async write(input:{sessionId:string;ownerId:string;index:number;bytes:Uint8Array}):Promise<{duplicate:boolean}>{
  if(!input||typeof input.sessionId!=='string'||!uuid.test(input.sessionId)||typeof input.ownerId!=='string'||!uuid.test(input.ownerId)||!Number.isSafeInteger(input.index)||input.index<0||input.index>=10000||!(input.bytes instanceof Uint8Array)||input.bytes.byteLength<1||input.bytes.byteLength>maxChunk)throw new ResumableUploadError('invalid');
  // Copy before hashing so the caller cannot alter the bytes during I/O.
  const bytes=Buffer.from(input.bytes),sha256=createHash('sha256').update(bytes).digest('hex');
  const record={sessionId:input.sessionId.toLowerCase(),ownerId:input.ownerId.toLowerCase(),index:input.index,sizeBytes:bytes.length,sha256};
  return this.options.store.recordChunk(record,()=>withSessionIoFence(this.root,record.sessionId,this.verify,()=>this.persist(record.sessionId,record.index,bytes,sha256)));
 }
 private async persist(sessionId:string,index:number,bytes:Buffer,sha256:string):Promise<void>{
  const rootPath=resolve(this.root.canonicalPath),identity=await this.verify(this.root);
  if(await realpath(rootPath).catch(()=>null)!==rootPath)throw new ResumableUploadError();
  const rootInfo=await lstat(rootPath);if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink())throw new ResumableUploadError();
  for(const library of this.libraries){
   const actual=await realpath(library.canonicalPath).catch(()=>resolve(library.canonicalPath));
   if(within(actual,rootPath)||within(rootPath,actual))throw new ResumableUploadError();
  }
  const flags=constants.O_RDONLY|(constants.O_DIRECTORY??0)|(constants.O_NOFOLLOW??0);
  const rootHandle=await open(rootPath,flags);
  try{
   const rootStat=await rootHandle.stat();await descriptorMount(rootHandle,identity);if(!rootStat.isDirectory())throw new ResumableUploadError();
   const sessionPath=child(rootHandle,rootPath,sessionId);
   try{await mkdir(sessionPath,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
   if(process.platform==='linux')await rootHandle.sync();
   const info=await lstat(sessionPath);if(!info.isDirectory()||info.isSymbolicLink()||info.dev!==rootStat.dev)throw new ResumableUploadError();
   const session=await open(sessionPath,flags);
   try{
    const stat=await session.stat();await descriptorMount(session,identity);if(!stat.isDirectory()||stat.dev!==rootStat.dev||stat.ino!==info.ino)throw new ResumableUploadError();
    const path=child(session,join(rootPath,sessionId),`chunk-${index}`),temporary=child(session,join(rootPath,sessionId),`.chunk-${index}.tmp`);
    const matches=async()=>{
     let pathStat;try{pathStat=await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
     if(!pathStat.isFile()||pathStat.isSymbolicLink()||pathStat.dev!==stat.dev||pathStat.size!==bytes.length)throw new ResumableUploadError('conflict');
     const file=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
     try{
      const before=await file.stat();await descriptorMount(file,identity);
      if(!before.isFile()||before.dev!==stat.dev||before.ino!==pathStat.ino||before.size!==bytes.length)throw new ResumableUploadError('conflict');
      const digest=createHash('sha256');for(let offset=0;offset<before.size;){const block=Buffer.alloc(Math.min(65536,before.size-offset));const {bytesRead}=await file.read(block,0,block.length,offset);if(!bytesRead)throw new ResumableUploadError('conflict');digest.update(block.subarray(0,bytesRead));offset+=bytesRead;}
      const after=await file.stat(),current=await lstat(path);
      if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||current.isSymbolicLink()||current.dev!==before.dev||current.ino!==before.ino||digest.digest('hex')!==sha256)throw new ResumableUploadError('conflict');
      return true;
     }finally{await file.close();}
    };
    if(!await matches()){
     try{const stale=await lstat(temporary);if(!stale.isFile()||stale.isSymbolicLink()||stale.dev!==stat.dev)throw new ResumableUploadError();await unlink(temporary);}
     catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
     const output=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0),0o600);
     try{
      await descriptorMount(output,identity);
      for(let offset=0;offset<bytes.length;){const result=await output.write(bytes,offset,bytes.length-offset,offset);if(!result.bytesWritten)throw new ResumableUploadError();offset+=result.bytesWritten;}
      await output.sync();
     }catch(error){await unlink(temporary).catch(()=>{});throw error;}finally{await output.close();}
     try{await link(temporary,path);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||!await matches())throw error;}
     finally{await unlink(temporary).catch(()=>{});}
     if(!await matches())throw new ResumableUploadError();
    }
    if(process.platform==='linux')await session.sync();
    const latest=await this.verify(this.root);if(identity?.mountId!==latest?.mountId)throw new ResumableUploadError();
    await descriptorMount(rootHandle,latest);await descriptorMount(session,latest);
    const currentRoot=await lstat(rootPath),currentSession=await lstat(sessionPath);
    if(currentRoot.isSymbolicLink()||currentRoot.dev!==rootStat.dev||currentRoot.ino!==rootStat.ino||currentSession.isSymbolicLink()||currentSession.dev!==stat.dev||currentSession.ino!==stat.ino)throw new ResumableUploadError();
   }finally{await session.close();}
  }finally{await rootHandle.close();}
 }
}
