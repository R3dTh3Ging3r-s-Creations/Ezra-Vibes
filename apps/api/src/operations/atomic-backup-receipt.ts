import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,realpath,rename,rmdir,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {backupAttestationTime,projectBackupEvidence,restoreAttestationTime} from '../modules/admin/backup-evidence.js';
import {maxSignedEvidenceBytes,trustedEvidenceKeys,verifySignedBackupEvidence} from './signed-backup-evidence.js';

const invalid=()=>new Error('Backup receipt publication refused');
const noEntry=(error:unknown)=>error instanceof Error&&'code' in error&&error.code==='ENOENT';
const fd=(dir:FileHandle,name:string)=>`/proc/self/fd/${dir.fd}/${name}`;
const outputName='backup-receipt.json';

async function protectedDirectory(path:string,uid:bigint,privateRead:boolean){
 if(!isAbsolute(path)||resolve(path)!==path||await realpath(path)!==path)throw invalid();
 const before=await lstat(path,{bigint:true});
 const dir=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_DIRECTORY);
 try{
  const stat=await dir.stat({bigint:true});
  if(!stat.isDirectory()||stat.dev!==before.dev||stat.ino!==before.ino||stat.uid!==uid||(stat.mode&(privateRead?0o077n:0o022n))!==0n)throw invalid();
  return dir;
 }catch(error){await dir.close();throw error;}
}
async function protectedEvent(dir:FileHandle,name:string,uid:bigint){
 let file:FileHandle;
 try{file=await open(fd(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
 catch(error){if(noEntry(error))return undefined;throw error;}
 try{
  const before=await file.stat({bigint:true});
  if(!before.isFile()||before.uid!==uid||before.nlink!==1n||before.size<1n||before.size>BigInt(maxSignedEvidenceBytes)||(before.mode&0o077n)!==0n)throw invalid();
  const buffer=Buffer.alloc(maxSignedEvidenceBytes+1);
  let count=0;
  while(count<buffer.length){
   const {bytesRead}=await file.read(buffer,count,buffer.length-count,count);
   if(!bytesRead)break;
   count+=bytesRead;
  }
  const after=await file.stat({bigint:true});
  if(BigInt(count)!==before.size||after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs)throw invalid();
  return new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,count));
 }finally{await file.close();}
}

async function withVerifiedInputs<T>(trustedPath:string,evidencePath:string,ownerUid:number,now:number,run:(projected:ReturnType<typeof projectBackupEvidence>,owned:[FileHandle,FileHandle])=>Promise<T>){
 if(process.platform!=='linux'||!Number.isSafeInteger(ownerUid)||ownerUid<0||!Number.isFinite(now))throw invalid();
 const uid=BigInt(ownerUid);
 const trust=await protectedDirectory(trustedPath,uid,true);
 try{
  const evidence=await protectedDirectory(evidencePath,uid,true);
  try{
   const [a,b]=await Promise.all([trust.stat({bigint:true}),evidence.stat({bigint:true})]);
   if(a.dev===b.dev&&a.ino===b.ino)throw invalid();
   const loaded=await Promise.all([
    protectedEvent(trust,'deployment-binding',uid),protectedEvent(trust,'backup-public.pem',uid),protectedEvent(trust,'restore-public.pem',uid),
    protectedEvent(evidence,'database-backup.signed.json',uid),protectedEvent(evidence,'isolated-restore.signed.json',uid),
   ]);
   const [binding,backupPem,restorePem,backupEnvelope,restoreEnvelope]=loaded;
   if(!binding||!backupPem||!restorePem)throw invalid();
   const keys=trustedEvidenceKeys(binding.replace(/\n$/,''),backupPem,restorePem);
   const backup=backupEnvelope===undefined?undefined:verifySignedBackupEvidence(backupEnvelope,'database-backup',keys.binding,keys.backup);
   const restore=restoreEnvelope===undefined?undefined:verifySignedBackupEvidence(restoreEnvelope,'restore-drill',keys.binding,keys.restore);
   if(backup===null||restore===null)throw invalid();
   for(const [value,validate] of [[backup,backupAttestationTime],[restore,restoreAttestationTime]] as const){
    if(value!==undefined&&Date.parse(validate(value)!)>now)throw invalid();
   }
   const projected=projectBackupEvidence(backup,restore,now);
   if(!projected.databaseBackupVerifiedAt&&!projected.isolatedRestoreVerifiedAt)throw invalid();
   return await run(projected,[trust,evidence]);
  }finally{await evidence.close();}
 }finally{await trust.close();}
}

export async function preflightSignedBackupReceipt(trustedPath:string,evidencePath:string,ownerUid:number,now=Date.now()){
 return withVerifiedInputs(trustedPath,evidencePath,ownerUid,now,async projected=>projected);
}

/** Prepared only; the application does not invoke or configure this publisher. */
export async function publishSignedBackupReceipt(trustedPath:string,evidencePath:string,destinationPath:string,ownerUid:number,now=Date.now()){
 if(process.platform!=='linux'||!Number.isSafeInteger(ownerUid)||ownerUid<0||!Number.isFinite(now))throw invalid();
 const uid=BigInt(ownerUid);
 // Hold the destination lock through evidence validation and projection so a
 // concurrent publisher cannot overtake a read of the trusted sources.
 const destination=await protectedDirectory(destinationPath,uid,false);
 try{
   const lock=fd(destination,'.backup-receipt.lock');
   await mkdir(lock,{mode:0o700});
   try{
    return await withVerifiedInputs(trustedPath,evidencePath,ownerUid,now,async(projected,owned)=>{
     const outputDir=await destination.stat({bigint:true});
     for(const source of owned){
      const inputDir=await source.stat({bigint:true});
      if(inputDir.dev===outputDir.dev&&inputDir.ino===outputDir.ino)throw invalid();
     }
     const output=fd(destination,outputName);
     const previous=await lstat(output,{bigint:true}).catch(error=>{if(noEntry(error))return undefined;throw error;});
     if(previous&&(!previous.isFile()||previous.uid!==uid||previous.nlink!==1n||(previous.mode&0o022n)!==0n))throw invalid();
     const temporary=fd(destination,`.backup-receipt.${randomUUID()}.tmp`);
     let removeTemporary=false;
     try{
      const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      removeTemporary=true;
      try{
       await file.writeFile(JSON.stringify(projected)+'\n','utf8');
       await file.chmod(0o644);
       await file.sync();
      }finally{await file.close();}
      await rename(temporary,output);
      removeTemporary=false;
      await destination.sync();
     }finally{
      if(removeTemporary)await unlink(temporary);
     }
     return projected;
    });
   }finally{await rmdir(lock);}
 }finally{await destination.close();}
}
