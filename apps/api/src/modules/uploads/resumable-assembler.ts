import {nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,open,readFile,realpath,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {verifyLinuxMount,type MountIdentity} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableSessionStore,ResumableUploadError} from './resumable-session-store.js';
import {withSessionIoFence} from './session-io-fence.js';

const within=(parent:string,child:string)=>{const value=relative(resolve(parent),resolve(child));return value===''||value!=='..'&&!value.startsWith('..'+sep)&&!isAbsolute(value);};
const privateStat=(info:{uid:number;mode:number})=>info.uid===process.getuid?.()&&(info.mode&0o077)===0;
async function mount(file:FileHandle,identity:MountIdentity|void){if(!identity)return;const info=await readFile(`/proc/self/fdinfo/${file.fd}`,'utf8');if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();}
/** Unwired private staging only. An assembled file is not a review record or
 * permission to publish; later consumers must rehash their copied bytes. */
export class ResumableAssembler {
 private readonly root:QuarantineRoot;private readonly libraries:NativeLibraryRoot[];private readonly verifyMount:(root:QuarantineRoot)=>Promise<MountIdentity|void>;
 constructor(private readonly options:{store:ResumableSessionStore;quarantineRoot:QuarantineRoot;libraryRoots:readonly LibraryRoot[];verifyMount?:(root:QuarantineRoot)=>Promise<MountIdentity|void>}){
  this.root={...options.quarantineRoot};this.libraries=options.libraryRoots.flatMap(nativeLibraryRoots).map(value=>({...value}));this.verifyMount=options.verifyMount??(root=>verifyLinuxMount({...root,purpose:'library'}));
  if(this.root.identityMode!==undefined||this.root.purpose!=='quarantine'||!this.libraries.length||this.libraries.some(root=>root.purpose!=='library')||!isAbsolute(this.root.canonicalPath)||!isAbsolute(this.root.mountPath)||!this.root.expectedFilesystemUuid||!within(this.root.mountPath,this.root.canonicalPath)||this.libraries.some(root=>within(root.canonicalPath,this.root.canonicalPath)||within(this.root.canonicalPath,root.canonicalPath)))throw new ResumableUploadError('invalid');
 }
 async assemble(sessionId:string,ownerId:string):Promise<void>{
  if(process.platform!=='linux')throw new ResumableUploadError('invalid');
  await this.options.store.assembleComplete(sessionId,ownerId,async(session,chunks)=>withSessionIoFence(this.root,session.id,this.verifyMount,async()=>{
   const rootPath=resolve(this.root.canonicalPath),identity=await this.verifyMount(this.root);
   if(await realpath(rootPath).catch(()=>null)!==rootPath)throw new ResumableUploadError();
   for(const library of this.libraries){const actual=await realpath(library.canonicalPath).catch(()=>resolve(library.canonicalPath));if(within(actual,rootPath)||within(rootPath,actual))throw new ResumableUploadError();}
   const prior=await lstat(rootPath);if(!prior.isDirectory()||prior.isSymbolicLink()||!privateStat(prior))throw new ResumableUploadError();
   const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW,root=await open(rootPath,flags);
   try{
    const rootStat=await root.stat();await mount(root,identity);if(!rootStat.isDirectory()||!privateStat(rootStat)||rootStat.dev!==prior.dev||rootStat.ino!==prior.ino)throw new ResumableUploadError();
    const sessionPath=join(`/proc/self/fd/${root.fd}`,session.id),entry=await lstat(sessionPath);
    if(!entry.isDirectory()||entry.isSymbolicLink()||!privateStat(entry)||entry.dev!==rootStat.dev)throw new ResumableUploadError();
    const dir=await open(sessionPath,flags);
    try{
     const stat=await dir.stat();await mount(dir,identity);if(!stat.isDirectory()||!privateStat(stat)||stat.dev!==entry.dev||stat.ino!==entry.ino)throw new ResumableUploadError();
     const base=`/proc/self/fd/${dir.fd}`,final=join(base,'assembled'),temporary=join(base,'.assembly.tmp');
     let existing;try{existing=await lstat(final);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
     if(existing){
      if(!existing.isFile()||existing.isSymbolicLink()||!privateStat(existing)||existing.dev!==stat.dev||existing.size!==session.sizeBytes)throw new ResumableUploadError();
      if(existing.nlink===2){const tmp=await lstat(temporary);if(!tmp.isFile()||tmp.isSymbolicLink()||!privateStat(tmp)||tmp.dev!==existing.dev||tmp.ino!==existing.ino||tmp.nlink!==2)throw new ResumableUploadError();await unlink(temporary);await dir.sync();existing=await lstat(final);}
      if(existing.nlink!==1)throw new ResumableUploadError();
      try{await lstat(temporary);throw new ResumableUploadError();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const file=await open(final,constants.O_RDONLY|constants.O_NOFOLLOW);
      try{const first=await file.stat();await mount(file,identity);if(!first.isFile()||!privateStat(first)||first.dev!==existing.dev||first.ino!==existing.ino||first.nlink!==1||first.size!==session.sizeBytes)throw new ResumableUploadError();
       const hash=createHash('sha256');for(let offset=0;offset<first.size;){const bytes=Buffer.alloc(Math.min(65536,first.size-offset)),read=await file.read(bytes,0,bytes.length,offset);if(!read.bytesRead)throw new ResumableUploadError();hash.update(bytes.subarray(0,read.bytesRead));offset+=read.bytesRead;}
       const end=await file.stat(),current=await lstat(final);if(!current.isFile()||current.isSymbolicLink()||!privateStat(current)||current.dev!==first.dev||current.ino!==first.ino||end.size!==first.size||end.mtimeMs!==first.mtimeMs||end.ctimeMs!==first.ctimeMs||hash.digest('hex')!==session.contentHash)throw new ResumableUploadError();
      }finally{await file.close();}
     }else{
      try{const stale=await lstat(temporary);if(!stale.isFile()||stale.isSymbolicLink()||!privateStat(stale)||stale.dev!==stat.dev||stale.nlink!==1)throw new ResumableUploadError();await unlink(temporary);}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const output=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);let linked=false;
      try{
       await mount(output,identity);const full=createHash('sha256');let position=0;
       for(const chunk of chunks){
        const path=join(base,`chunk-${chunk.index}`),atPath=await lstat(path);if(!atPath.isFile()||atPath.isSymbolicLink()||!privateStat(atPath)||atPath.dev!==stat.dev||atPath.nlink!==1||atPath.size!==chunk.sizeBytes)throw new ResumableUploadError();
        const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
        try{const first=await file.stat();await mount(file,identity);if(!first.isFile()||!privateStat(first)||first.dev!==atPath.dev||first.ino!==atPath.ino||first.nlink!==1||first.size!==chunk.sizeBytes)throw new ResumableUploadError();
         const digest=createHash('sha256');for(let offset=0;offset<first.size;){const bytes=Buffer.alloc(Math.min(65536,first.size-offset)),read=await file.read(bytes,0,bytes.length,offset);if(!read.bytesRead)throw new ResumableUploadError();const value=bytes.subarray(0,read.bytesRead);digest.update(value);full.update(value);for(let written=0;written<value.length;){const result=await output.write(value,written,value.length-written,position+written);if(!result.bytesWritten)throw new ResumableUploadError();written+=result.bytesWritten;}offset+=value.length;position+=value.length;}
         const end=await file.stat(),current=await lstat(path);if(end.size!==first.size||end.mtimeMs!==first.mtimeMs||end.ctimeMs!==first.ctimeMs||current.isSymbolicLink()||current.dev!==first.dev||current.ino!==first.ino||digest.digest('hex')!==chunk.sha256)throw new ResumableUploadError();
        }finally{await file.close();}
       }
       if(position!==session.sizeBytes||full.digest('hex')!==session.contentHash)throw new ResumableUploadError();
       await output.sync();await link(temporary,final);linked=true;await dir.sync();await unlink(temporary);await dir.sync();
      }finally{await output.close();if(!linked)await unlink(temporary).catch(()=>{});}
     }
     const current=await lstat(sessionPath),currentRoot=await lstat(rootPath),latest=await this.verifyMount(this.root);
     if(current.isSymbolicLink()||!privateStat(current)||current.dev!==stat.dev||current.ino!==stat.ino||currentRoot.isSymbolicLink()||!privateStat(currentRoot)||currentRoot.dev!==rootStat.dev||currentRoot.ino!==rootStat.ino||identity?.mountId!==latest?.mountId)throw new ResumableUploadError();
     await mount(root,latest);await mount(dir,latest);
    }finally{await dir.close();}
   }finally{await root.close();}
  }));
 }
}
