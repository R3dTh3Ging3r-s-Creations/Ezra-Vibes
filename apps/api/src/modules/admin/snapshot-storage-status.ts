import {constants} from 'node:fs';
import {lstat,open,realpath,statfs} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';

export type SnapshotStorageStatus='room-for-one'|'low-headroom'|'not-configured'|'unknown';
export type SnapshotStorageSettings={directory:string;maxFileBytes:number};
type Space={bsize:bigint;bavail:bigint;files:bigint;ffree:bigint};

export function classifySnapshotHeadroom(space:Space,maxFileBytes:number):SnapshotStorageStatus{
 if(!Number.isSafeInteger(maxFileBytes)||maxFileBytes<1||space.bsize<=0n||space.bavail<0n||space.files<0n||space.ffree<0n)return 'unknown';
 if(space.files>0n&&space.ffree===0n)return 'low-headroom';
 return space.bsize*space.bavail<BigInt(maxFileBytes)?'low-headroom':'room-for-one';
}

/** Check only the guarded scratch filesystem, not contents or actual writeability. */
export async function checkSnapshotStorage(settings?:SnapshotStorageSettings,measure:(descriptorPath:string)=>Promise<Space>=path=>statfs(path,{bigint:true})):Promise<SnapshotStorageStatus>{
 if(!settings)return 'not-configured';
 const {directory,maxFileBytes}=settings,uid=process.getuid?.();
 if(process.platform!=='linux'||uid===undefined||!isAbsolute(directory)||resolve(directory)!==directory)return 'unknown';
 try{
  if(await realpath(directory)!==directory)return 'unknown';
  const handle=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   const opened=await handle.stat({bigint:true});
   if(!opened.isDirectory()||opened.uid!==BigInt(uid)||(opened.mode&0o077n)!==0n)return 'unknown';
   const space=await measure(`/proc/self/fd/${handle.fd}`);
   const final=await lstat(directory,{bigint:true});
   if(!final.isDirectory()||final.dev!==opened.dev||final.ino!==opened.ino||final.mode!==opened.mode||final.uid!==opened.uid||await realpath(directory)!==directory)return 'unknown';
   return classifySnapshotHeadroom(space,maxFileBytes);
  }finally{await handle.close();}
 }catch{return 'unknown';}
}
