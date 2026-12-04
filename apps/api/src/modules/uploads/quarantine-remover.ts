import {nativeLibraryRoots,type NativeLibraryRoot} from '../library/root-config.js';
import {constants} from 'node:fs';
import {lstat,open,opendir,readFile,realpath,rmdir,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {verifyLinuxMount,type MountIdentity} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {ResumableUploadError} from './resumable-session-store.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {withSessionIoFence} from './session-io-fence.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const within=(parent:string,child:string)=>{const path=relative(resolve(parent),resolve(child));return path===''||path!=='..'&&!path.startsWith('..'+sep)&&!isAbsolute(path);};
async function mount(handle:FileHandle,identity:MountIdentity|void){
 if(!identity)return;const info=await readFile(`/proc/self/fdinfo/${handle.fd}`,'utf8');
 if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();
}
function privateStat(value:{uid:number;mode:number}){return value.uid===process.getuid?.()&&(value.mode&0o077)===0;}

/** Internal only. Call under cleanupAbandoned's database row lock: no writer
 * can create chunks during deletion. Failure retains the database reservation.
 * The quarantine root must be exclusively owned by this service account. */
export class QuarantineRemover {
 private readonly root:QuarantineRoot;private readonly libraries:NativeLibraryRoot[];
 private readonly verify:(root:QuarantineRoot)=>Promise<MountIdentity|void>;
 constructor(options:{quarantineRoot:QuarantineRoot;libraryRoots:readonly LibraryRoot[];verifyMount?:(root:QuarantineRoot)=>Promise<MountIdentity|void>}){
  this.root={...options.quarantineRoot};this.libraries=options.libraryRoots.flatMap(nativeLibraryRoots).map(value=>({...value}));
  this.verify=options.verifyMount??(root=>verifyLinuxMount({...root,purpose:'library'}));
  if(this.root.identityMode!==undefined||this.root.purpose!=='quarantine'||!this.libraries.length||this.libraries.some(root=>root.purpose!=='library')||!isAbsolute(this.root.canonicalPath)||!isAbsolute(this.root.mountPath)||!this.root.expectedFilesystemUuid||!within(this.root.mountPath,this.root.canonicalPath)||this.libraries.some(root=>within(root.canonicalPath,this.root.canonicalPath)||within(this.root.canonicalPath,root.canonicalPath)))throw new ResumableUploadError('invalid');
 }
 async remove(sessionId:string,chunkCount:number,assemblyReserved=false):Promise<void>{
  if(process.platform!=='linux'||!uuid.test(sessionId)||!Number.isSafeInteger(chunkCount)||chunkCount<1||chunkCount>10000||typeof assemblyReserved!=='boolean')throw new ResumableUploadError('invalid');
  return withSessionIoFence(this.root,sessionId,this.verify,()=>this.removeLocked(sessionId,chunkCount,assemblyReserved));
 }
 private async removeLocked(sessionId:string,chunkCount:number,assemblyReserved:boolean):Promise<void>{
  const path=resolve(this.root.canonicalPath),identity=await this.verify(this.root);
  if(await realpath(path).catch(()=>null)!==path)throw new ResumableUploadError();
  for(const library of this.libraries){const actual=await realpath(library.canonicalPath).catch(()=>resolve(library.canonicalPath));if(within(actual,path)||within(path,actual))throw new ResumableUploadError();}
  const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
  const before=await lstat(path);if(!before.isDirectory()||before.isSymbolicLink()||!privateStat(before))throw new ResumableUploadError();
  const root=await open(path,flags);
  try{
   const rootStat=await root.stat();await mount(root,identity);if(!rootStat.isDirectory()||!privateStat(rootStat)||rootStat.dev!==before.dev||rootStat.ino!==before.ino)throw new ResumableUploadError();
   const verifyRoot=async()=>{const latest=await this.verify(this.root);if(identity?.mountId!==latest?.mountId)throw new ResumableUploadError();await mount(root,latest);const current=await lstat(path);if(current.isSymbolicLink()||!privateStat(current)||current.dev!==rootStat.dev||current.ino!==rootStat.ino)throw new ResumableUploadError();};
   const sessionPath=join(`/proc/self/fd/${root.fd}`,sessionId.toLowerCase());let entry;
   try{entry=await lstat(sessionPath);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){await root.sync();await verifyRoot();return;}throw error;}
   if(!entry.isDirectory()||entry.isSymbolicLink()||!privateStat(entry)||entry.dev!==rootStat.dev)throw new ResumableUploadError();
   const session=await open(sessionPath,flags);
   try{
    const stat=await session.stat();await mount(session,identity);if(!stat.isDirectory()||!privateStat(stat)||stat.dev!==entry.dev||stat.ino!==entry.ino)throw new ResumableUploadError();
    const dirPath=`/proc/self/fd/${session.fd}`,dir=await opendir(dirPath),entries:{name:string;dev:number;ino:number;nlink:number}[]=[];
    for await(const item of dir){
     if(entries.length>=chunkCount*2+(assemblyReserved?2:0))throw new ResumableUploadError();
     const parsed=/^(?:chunk-(0|[1-9][0-9]*)|\.chunk-(0|[1-9][0-9]*)\.tmp)$/.exec(item.name);
     const assembly=assemblyReserved&&(item.name==='assembled'||item.name==='.assembly.tmp');
     if(!assembly&&(!parsed||Number(parsed[1]??parsed[2])>=chunkCount))throw new ResumableUploadError();
     const info=await lstat(join(dirPath,item.name));if(!info.isFile()||info.isSymbolicLink()||!privateStat(info)||info.dev!==stat.dev)throw new ResumableUploadError();
     const file=await open(join(dirPath,item.name),constants.O_RDONLY|constants.O_NOFOLLOW);
     try{const actual=await file.stat();await mount(file,identity);if(!actual.isFile()||!privateStat(actual)||actual.dev!==info.dev||actual.ino!==info.ino||actual.nlink!==info.nlink)throw new ResumableUploadError();}
     finally{await file.close();}
     entries.push({name:item.name,dev:info.dev,ino:info.ino,nlink:info.nlink});
    }
    const links=new Map<string,number>();for(const item of entries){const key=`${item.dev}:${item.ino}`;links.set(key,(links.get(key)??0)+1);}
    for(const item of entries)if(item.nlink!==links.get(`${item.dev}:${item.ino}`))throw new ResumableUploadError();
    for(const item of entries){const target=join(dirPath,item.name),current=await lstat(target);if(!current.isFile()||current.isSymbolicLink()||!privateStat(current)||current.dev!==item.dev||current.ino!==item.ino)throw new ResumableUploadError();await unlink(target);}
    await session.sync();const current=await lstat(sessionPath);if(current.isSymbolicLink()||!privateStat(current)||current.dev!==stat.dev||current.ino!==stat.ino)throw new ResumableUploadError();
    await rmdir(sessionPath);await root.sync();
    await verifyRoot();
   }finally{await session.close();}
  }finally{await root.close();}
 }
}
