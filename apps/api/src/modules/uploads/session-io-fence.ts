import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath,type FileHandle} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import type {MountIdentity} from '../library/mount-verifier.js';
import type {QuarantineRoot} from './resumable-chunk-writer.js';
import {ResumableUploadError} from './resumable-session-store.js';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const privateStat=(info:{uid:number;mode:number})=>info.uid===process.getuid?.()&&(info.mode&0o077)===0;
async function mount(file:FileHandle,identity:MountIdentity|void){if(!identity)return;const info=await readFile(`/proc/self/fdinfo/${file.fd}`,'utf8');if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==identity.mountId)throw new ResumableUploadError();}
async function lock(fd:number):Promise<void>{
 await new Promise<void>((accept,reject)=>{
  // fd 3 is a duplicate of the parent descriptor. Linux flock attaches the
  // lock to that shared open file description, so it survives helper exit.
  const child=spawn('/usr/bin/flock',['--exclusive','--nonblock','3'],{stdio:['ignore','ignore','ignore',fd]});let settled=false;
  const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):accept();};
  const timer=setTimeout(()=>{child.kill('SIGKILL');finish(new ResumableUploadError());},5000);
  child.once('error',()=>finish(new ResumableUploadError()));child.once('exit',code=>finish(code===0?undefined:new ResumableUploadError()));
 });
}
/** Acquire after the DB session row lock, and keep the descriptor open until
 * all physical I/O finishes, even if the DB connection is lost. Lock files are
 * intentionally retained: safe orphan cleanup is a separate release gate. */
export async function withSessionIoFence<T>(root:QuarantineRoot,sessionId:string,verify:(root:QuarantineRoot)=>Promise<MountIdentity|void>,work:()=>Promise<T>):Promise<T>{
 if(process.platform!=='linux'||!uuid.test(sessionId))throw new ResumableUploadError('invalid');
 return withNamedIoFence(root,`.session-lock-${sessionId.toLowerCase()}`,verify,work);
}
/** Experimental global admission fence. Every scanner and publisher must use
 * the same stable root before it can protect publication across DB loss. */
export async function withGlobalIoFence<T>(root:QuarantineRoot,verify:(root:QuarantineRoot)=>Promise<MountIdentity|void>,work:()=>Promise<T>):Promise<T>{
 if(process.platform!=='linux')throw new ResumableUploadError('invalid');
 return withNamedIoFence(root,'.global-media-admission',verify,work);
}
async function withNamedIoFence<T>(root:QuarantineRoot,name:string,verify:(root:QuarantineRoot)=>Promise<MountIdentity|void>,work:()=>Promise<T>):Promise<T>{
 if(!root||root.purpose!=='quarantine'||!isAbsolute(root.canonicalPath)||!isAbsolute(root.mountPath)||!root.expectedFilesystemUuid)throw new ResumableUploadError('invalid');
 const within=relative(resolve(root.mountPath),resolve(root.canonicalPath));if(within==='..'||within.startsWith(`..${sep}`)||isAbsolute(within))throw new ResumableUploadError('invalid');
 const rootPath=resolve(root.canonicalPath),identity=await verify(root),before=await lstat(rootPath);
 if(!before.isDirectory()||before.isSymbolicLink()||!privateStat(before)||await realpath(rootPath).catch(()=>null)!==rootPath)throw new ResumableUploadError();
 const directory=await open(rootPath,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  const stat=await directory.stat();await mount(directory,identity);if(!stat.isDirectory()||!privateStat(stat)||stat.dev!==before.dev||stat.ino!==before.ino)throw new ResumableUploadError();
  const path=join(`/proc/self/fd/${directory.fd}`,name),file=await open(path,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{
   const first=await file.stat();await mount(file,identity);if(!first.isFile()||!privateStat(first)||first.dev!==stat.dev||first.nlink!==1)throw new ResumableUploadError();
   await lock(file.fd);
   const current=await lstat(path),rootCurrent=await lstat(rootPath),latest=await verify(root);
   if(!current.isFile()||current.isSymbolicLink()||!privateStat(current)||current.nlink!==1||current.dev!==first.dev||current.ino!==first.ino||rootCurrent.isSymbolicLink()||!privateStat(rootCurrent)||rootCurrent.dev!==stat.dev||rootCurrent.ino!==stat.ino||identity?.mountId!==latest?.mountId)throw new ResumableUploadError();
   await mount(directory,latest);await mount(file,latest);return await work();
  }finally{await file.close();}
 }finally{await directory.close();}
}
