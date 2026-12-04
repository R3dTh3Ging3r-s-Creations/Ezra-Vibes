import {nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {verifyLinuxMount,type MountIdentity} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableSessionStore,ResumableUploadError} from './resumable-session-store.js';
import {withSessionIoFence} from './session-io-fence.js';

const within=(parent:string,child:string)=>{const value=relative(resolve(parent),resolve(child));return value===''||value!=='..'&&!value.startsWith('..'+sep)&&!isAbsolute(value);};
const privateStat=(info:{uid:number;mode:number})=>info.uid===process.getuid?.()&&(info.mode&0o077)===0;
async function mount(file:FileHandle,identity:MountIdentity|void){if(!identity)return;const info=await readFile(`/proc/self/fdinfo/${file.fd}`,'utf8');if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();}

/** Unwired verification only. The result is not an authorization: files can
 * change after this call, so an eventual approval bridge must rehash the bytes
 * it actually copies and validate the entire output before exposing it. */
export class ResumableVerifier {
 private readonly root:QuarantineRoot;private readonly libraries:NativeLibraryRoot[];private readonly verifyMount:(root:QuarantineRoot)=>Promise<MountIdentity|void>;
 constructor(private readonly options:{store:ResumableSessionStore;quarantineRoot:QuarantineRoot;libraryRoots:readonly LibraryRoot[];verifyMount?:(root:QuarantineRoot)=>Promise<MountIdentity|void>}){
  this.root={...options.quarantineRoot};this.libraries=options.libraryRoots.flatMap(nativeLibraryRoots).map(value=>({...value}));this.verifyMount=options.verifyMount??(root=>verifyLinuxMount({...root,purpose:'library'}));
  if(this.root.identityMode!==undefined||this.root.purpose!=='quarantine'||!this.libraries.length||this.libraries.some(root=>root.purpose!=='library')||!isAbsolute(this.root.canonicalPath)||!isAbsolute(this.root.mountPath)||!this.root.expectedFilesystemUuid||!within(this.root.mountPath,this.root.canonicalPath)||this.libraries.some(root=>within(root.canonicalPath,this.root.canonicalPath)||within(this.root.canonicalPath,root.canonicalPath)))throw new ResumableUploadError('invalid');
 }
 async verify(sessionId:string,ownerId:string):Promise<void>{
  if(process.platform!=='linux')throw new ResumableUploadError('invalid');
  await this.options.store.verifyComplete(sessionId,ownerId,async(session,chunks)=>withSessionIoFence(this.root,session.id,this.verifyMount,async()=>{
   const rootPath=resolve(this.root.canonicalPath),identity=await this.verifyMount(this.root);
   if(await realpath(rootPath).catch(()=>null)!==rootPath)throw new ResumableUploadError();
   for(const library of this.libraries){const actual=await realpath(library.canonicalPath).catch(()=>resolve(library.canonicalPath));if(within(actual,rootPath)||within(rootPath,actual))throw new ResumableUploadError();}
   const before=await lstat(rootPath);if(!before.isDirectory()||before.isSymbolicLink()||!privateStat(before))throw new ResumableUploadError();
   const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW,root=await open(rootPath,flags);
   try{
    const rootStat=await root.stat();await mount(root,identity);if(!rootStat.isDirectory()||!privateStat(rootStat)||rootStat.dev!==before.dev||rootStat.ino!==before.ino)throw new ResumableUploadError();
    const sessionPath=join(`/proc/self/fd/${root.fd}`,session.id),entry=await lstat(sessionPath);
    if(!entry.isDirectory()||entry.isSymbolicLink()||!privateStat(entry)||entry.dev!==rootStat.dev)throw new ResumableUploadError();
    const directory=await open(sessionPath,flags);
    try{
     const stat=await directory.stat();await mount(directory,identity);if(!stat.isDirectory()||!privateStat(stat)||stat.dev!==entry.dev||stat.ino!==entry.ino)throw new ResumableUploadError();
     const full=createHash('sha256'),files:{path:string;dev:number;ino:number;size:number;mtimeMs:number;ctimeMs:number}[]=[];let total=0;
     for(const chunk of chunks){
      const path=join(`/proc/self/fd/${directory.fd}`,`chunk-${chunk.index}`),atPath=await lstat(path);
      if(!atPath.isFile()||atPath.isSymbolicLink()||!privateStat(atPath)||atPath.dev!==stat.dev||atPath.nlink!==1||atPath.size!==chunk.sizeBytes)throw new ResumableUploadError();
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
      try{
       const first=await file.stat();await mount(file,identity);if(!first.isFile()||!privateStat(first)||first.dev!==atPath.dev||first.ino!==atPath.ino||first.nlink!==1||first.size!==chunk.sizeBytes)throw new ResumableUploadError();
       const digest=createHash('sha256');for(let offset=0;offset<first.size;){const bytes=Buffer.alloc(Math.min(65536,first.size-offset)),read=await file.read(bytes,0,bytes.length,offset);if(!read.bytesRead)throw new ResumableUploadError();const value=bytes.subarray(0,read.bytesRead);digest.update(value);full.update(value);offset+=read.bytesRead;total+=read.bytesRead;}
       const end=await file.stat();if(end.size!==first.size||end.mtimeMs!==first.mtimeMs||end.ctimeMs!==first.ctimeMs||digest.digest('hex')!==chunk.sha256)throw new ResumableUploadError();
       files.push({path,dev:first.dev,ino:first.ino,size:first.size,mtimeMs:first.mtimeMs,ctimeMs:first.ctimeMs});
      }finally{await file.close();}
     }
     if(total!==session.sizeBytes||full.digest('hex')!==session.contentHash)throw new ResumableUploadError();
     for(const file of files){const current=await lstat(file.path);if(!current.isFile()||current.isSymbolicLink()||!privateStat(current)||current.nlink!==1||current.dev!==file.dev||current.ino!==file.ino||current.size!==file.size||current.mtimeMs!==file.mtimeMs||current.ctimeMs!==file.ctimeMs)throw new ResumableUploadError();}
     const current=await lstat(sessionPath),rootCurrent=await lstat(rootPath),latest=await this.verifyMount(this.root);
     if(current.isSymbolicLink()||!privateStat(current)||current.dev!==stat.dev||current.ino!==stat.ino||rootCurrent.isSymbolicLink()||!privateStat(rootCurrent)||rootCurrent.dev!==rootStat.dev||rootCurrent.ino!==rootStat.ino||identity?.mountId!==latest?.mountId)throw new ResumableUploadError();
     await mount(root,latest);await mount(directory,latest);
    }finally{await directory.close();}
   }finally{await root.close();}
  }));
 }
}
