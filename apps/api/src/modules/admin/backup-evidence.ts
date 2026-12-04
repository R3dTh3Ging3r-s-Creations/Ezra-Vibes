const hour=60*60*1000;
export const backupEvidenceLimit=1024;
export const backupMaxAge=36*hour;
export const restoreMaxAge=31*24*hour;
const service='ezra-audio';
const scope='postgresql-database';
const sha256=/^[a-f\d]{64}$/;

type Receipt={version:2;service:typeof service;scope:typeof scope;databaseBackupVerifiedAt:string|null;isolatedRestoreVerifiedAt:string|null};

function exact(source:string,keys:string):Record<string,unknown>|null{
 if(Buffer.byteLength(source)>backupEvidenceLimit)return null;
 try{
  const value:unknown=JSON.parse(source);
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==keys)return null;
  return value as Record<string,unknown>;
 }catch{return null;}
}

function timestamp(value:unknown):value is string{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))return false;
 const milliseconds=Date.parse(value);
 return Number.isFinite(milliseconds)&&new Date(milliseconds).toISOString()===value;
}

export function parseBackupReceipt(source:string):Receipt|null{
 const value=exact(source,'databaseBackupVerifiedAt,isolatedRestoreVerifiedAt,scope,service,version');
 if(value?.version!==2||value.service!==service||value.scope!==scope)return null;
 const {databaseBackupVerifiedAt,isolatedRestoreVerifiedAt}=value;
 if(databaseBackupVerifiedAt!==null&&!timestamp(databaseBackupVerifiedAt))return null;
 if(isolatedRestoreVerifiedAt!==null&&!timestamp(isolatedRestoreVerifiedAt))return null;
 return {version:2,service,scope,databaseBackupVerifiedAt,isolatedRestoreVerifiedAt};
}

function current(value:unknown,now:number,maxAge:number):string|null{
 if(!timestamp(value)||!Number.isFinite(now))return null;
 const age=now-Date.parse(value);
 return age>=0&&age<=maxAge?value:null;
}

function identity(value:Record<string,unknown>):boolean{
 return value.version===1&&value.service===service&&value.scope===scope&&value.archiveEncryption==='verified';
}

export function backupAttestationTime(source:string):string|null{
 const value=exact(source,'archiveEncryption,archiveVerification,kind,scope,service,verifiedAt,version');
 return value&&identity(value)&&value.kind==='database-backup'&&value.archiveVerification==='passed'&&timestamp(value.verifiedAt)
  ?value.verifiedAt:null;
}

export function restoreAttestationTime(source:string):string|null{
 const value=exact(source,'archiveEncryption,expectedSnapshot,kind,restoredSnapshot,scope,service,target,verification,verifiedAt,version');
 return value&&identity(value)&&value.kind==='restore-drill'&&value.target==='isolated-postgresql'&&
  value.verification==='complete-schema-and-table-fingerprints-match'&&typeof value.expectedSnapshot==='string'&&
  sha256.test(value.expectedSnapshot)&&value.expectedSnapshot===value.restoredSnapshot&&timestamp(value.verifiedAt)
  ?value.verifiedAt:null;
}

/**
 * Pure projection of TWO independently attested, app-specific evidence events.
 * Does not authenticate the producer; callers must attest those events at source
 * and must not pass raw fleet records or files from untrusted directories.
 */
export function projectBackupEvidence(backup:string|undefined,restore:string|undefined,now=Date.now()):Receipt{
 return {
  version:2,service,scope,
  databaseBackupVerifiedAt:current(backup===undefined?null:backupAttestationTime(backup),now,backupMaxAge),
  isolatedRestoreVerifiedAt:current(restore===undefined?null:restoreAttestationTime(restore),now,restoreMaxAge)
 };
}
