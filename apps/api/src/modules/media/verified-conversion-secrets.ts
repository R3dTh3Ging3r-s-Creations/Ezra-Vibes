import {constants,type Stats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,resolve} from 'node:path';

const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mode===b.mode&&a.uid===b.uid&&a.nlink===b.nlink&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;

/** Linux-only protected raw 32-byte shared key; no key material enters logs. */
export async function readVerifiedConversionSecret(path:string):Promise<Buffer>{
 if(process.platform!=='linux'||!isAbsolute(path)||resolve(path)!==path)throw new Error('Invalid verified conversion secret');
 let handle:Awaited<ReturnType<typeof open>>|undefined;const bytes=Buffer.alloc(33);
 try{
  const parent=dirname(path),parentStat=await lstat(parent);
  if(!parentStat.isDirectory()||parentStat.isSymbolicLink()||await realpath(parent)!==parent||(parentStat.mode&0o022)!==0||![0,process.getuid?.()].includes(parentStat.uid))throw new Error('Invalid secret directory');
  handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const before=await handle.stat();
  if(!before.isFile()||before.size!==32||before.nlink!==1||(before.mode&0o077)!==0||before.uid!==process.getuid?.()||await realpath(path)!==path)throw new Error('Invalid secret file');
  let offset=0;while(offset<bytes.length){const result=await handle.read(bytes,offset,bytes.length-offset,offset);if(!result.bytesRead)break;offset+=result.bytesRead;}const after=await handle.stat();
  if(offset!==32||!same(before,after))throw new Error('Invalid secret file');
  return Buffer.from(bytes.subarray(0,32));
 }catch{throw new Error('Invalid verified conversion secret');}
 finally{bytes.fill(0);await handle?.close().catch(()=>{});}
}

/** Check the endpoint and its parent before an authenticated challenge. */
export async function validateVerifiedConversionSocket(path:string):Promise<void>{
 if(process.platform!=='linux'||!isAbsolute(path)||resolve(path)!==path)throw new Error('Invalid verified conversion socket');
 try{
  const parent=dirname(path),dir=await lstat(parent),socket=await lstat(path);
  if(!dir.isDirectory()||dir.isSymbolicLink()||await realpath(parent)!==parent||dir.uid!==process.getuid?.()||(dir.mode&0o077)!==0||!socket.isSocket()||socket.uid!==process.getuid?.()||(socket.mode&0o077)!==0||await realpath(path)!==path)throw new Error('Invalid socket');
 }catch{throw new Error('Invalid verified conversion socket');}
}
