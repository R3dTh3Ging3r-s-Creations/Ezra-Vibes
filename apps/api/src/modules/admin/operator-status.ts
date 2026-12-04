import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {validateVerifiedConversionSocket} from '../media/verified-conversion-secrets.js';
import {backupEvidenceLimit,backupMaxAge,parseBackupReceipt,restoreMaxAge} from './backup-evidence.js';
import type {CacheStatus,LibraryConditions,MountStatus} from './library-conditions.js';
import type {SnapshotStorageStatus} from './snapshot-storage-status.js';
import type {MembersSnapshotStatus,ReadMembersSnapshotStatus} from './members-snapshot-observation.js';
import {bounded} from '../members/member-repository.js';

const receiptPath='/run/ezra-audio/backup-receipt.json';
const limit=backupEvidenceLimit;
type Freshness={state:'unknown'|'fresh'|'stale';verifiedAt:string|null};
type Receipt=NonNullable<ReturnType<typeof parseBackupReceipt>>;
type WorkerSocketStatus='not-configured'|'reachable'|'unavailable'|'unknown';
type Result={membersSnapshot:MembersSnapshotStatus;snapshotStorage:SnapshotStorageStatus;libraryMounts:MountStatus;metadataCache:CacheStatus;chapterWorkerSocket:WorkerSocketStatus;database:'reachable'|'unavailable'|'unknown';databaseBackup:Freshness;isolatedRestore:Freshness};

async function readBackupReceipt():Promise<Receipt|null>{
 const file=await open(receiptPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const before=await file.stat({bigint:true});
  if(!before.isFile()||before.uid!==0n||(before.mode&0o022n)!==0n||before.size<1n||before.size>BigInt(limit))return null;
  const buffer=Buffer.alloc(limit+1);
  let count=0;
  while(count<buffer.length){
   const {bytesRead}=await file.read(buffer,count,buffer.length-count,count);
   if(!bytesRead)break;
   count+=bytesRead;
  }
  const after=await file.stat({bigint:true});
  if(BigInt(count)!==before.size||after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs)return null;
  return parseBackupReceipt(buffer.toString('utf8',0,count));
 }finally{await file.close();}
}

function freshness(value:string|null|undefined,now:number,maxAge:number):Freshness{
 const verified=value?Date.parse(value):NaN;
 if(!Number.isFinite(verified)||verified>now)return {state:'unknown',verifiedAt:null};
 return {state:now-verified<=maxAge?'fresh':'stale',verifiedAt:value!};
}

// Only one check of each dependency stays in flight. A slow receipt
// does not change the database observation or multiply stuck reads.
function singleFlight<T>(probe:()=>Promise<T>){
 let pending:Promise<T>|undefined;
 return ():Promise<T>=>{
  if(!pending){
   const task=Promise.resolve().then(probe);
   pending=task;
   const clear=()=>{if(pending===task)pending=undefined;};
   void task.then(clear,clear);
  }
  return pending;
 };
}

/** Connect without sending HTTP, media, or control bytes. Not a conversion check. */
export function chapterWorkerSocketProbe(path:string|undefined){
 if(path===undefined)return undefined;
 return async()=>{
  await validateVerifiedConversionSocket(path);
  await new Promise<void>((resolve,reject)=>{
   const socket=createConnection({path});
   const timer=setTimeout(()=>{socket.destroy();reject(Error('Chapter worker connection timed out'));},1_000);
   socket.once('connect',()=>{clearTimeout(timer);socket.destroy();resolve();});
   socket.once('error',error=>{clearTimeout(timer);socket.destroy();reject(error);});
  });
 };
}

export function createOperatorStatus(probe:()=>Promise<unknown>,read=readBackupReceipt,clock=Date.now,chapterWorker?:()=>Promise<void>,library?:LibraryConditions,membersSnapshot?:ReadMembersSnapshotStatus){
 const databaseStatus=singleFlight(() => Promise.resolve().then(probe)
  .then(()=>'reachable' as const,()=>'unavailable' as const));
 const receiptStatus=singleFlight(read);
 const mountStatus=singleFlight(async()=>library?library.checkMount():'unknown' as const);
 const snapshotStatus=singleFlight(async()=>library?library.checkSnapshotStorage():'unknown' as const);
 const workerStatus=singleFlight(async():Promise<WorkerSocketStatus>=>{
  if(!chapterWorker)return 'not-configured';
  try{await chapterWorker();return 'reachable';}catch{return 'unavailable';}
 });
 return async():Promise<Result>=>{
  const [database,receipt,chapterWorkerSocket,libraryMounts,snapshotStorage]=await Promise.all([
   bounded(databaseStatus,2_000).catch(()=>'unknown' as const),
   bounded(receiptStatus,2_000).catch(()=>null),
   bounded(workerStatus,2_000).catch(()=>'unknown' as const),
   bounded(mountStatus,2_000).catch(()=>'unknown' as const),
   bounded(snapshotStatus,2_000).catch(()=>'unknown' as const)
  ]);
  const now=clock();
  return {database,membersSnapshot:membersSnapshot?.()??'unknown',chapterWorkerSocket,libraryMounts,snapshotStorage,metadataCache:library?.metadataCache??'unknown',databaseBackup:freshness(receipt?.databaseBackupVerifiedAt,now,backupMaxAge),isolatedRestore:freshness(receipt?.isolatedRestoreVerifiedAt,now,restoreMaxAge)};
 };
}
