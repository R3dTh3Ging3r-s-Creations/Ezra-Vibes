import {createPublicKey,verify,type KeyObject} from 'node:crypto';
import {backupAttestationTime,backupEvidenceLimit,restoreAttestationTime} from '../modules/admin/backup-evidence.js';

export const maxSignedEvidenceBytes=2048;
const domain='ezra-audio/postgresql-backup-evidence/v1';
const bindingPattern=/^[a-f0-9]{64}$/;
export type EvidenceRole='database-backup'|'restore-drill';

export function trustedEvidenceKeys(binding:string,backupPem:string,restorePem:string){
 function parse(pem:string){
  if(!/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----\n?$/.test(pem))throw Error('Wrong evidence trust key format');
  const key=createPublicKey(pem);
  if(key.asymmetricKeyType!=='ed25519')throw Error('Wrong evidence trust key type');
  return key;
 }
 if(!bindingPattern.test(binding))throw Error('Wrong deployment evidence binding');
 const backup=parse(backupPem),restore=parse(restorePem);
 if(backup.equals(restore))throw Error('Evidence roles must use different trust keys');
 return {binding,backup,restore};
}

export function signedEvidenceMessage(role:EvidenceRole,binding:string,payload:string):Buffer{
 return Buffer.from(JSON.stringify([domain,role,binding,payload]),'utf8');
}

export function verifySignedBackupEvidence(source:string,role:EvidenceRole,binding:string,key:KeyObject):string|null{
 if(Buffer.byteLength(source)>maxSignedEvidenceBytes||!bindingPattern.test(binding)||key.asymmetricKeyType!=='ed25519')return null;
 try{
  const value=JSON.parse(source);
  if(!value||typeof value!=='object'||Array.isArray(value)||
   Object.keys(value).sort().join(',')!=='binding,payload,role,signature,version'||
   value.version!==1||value.role!==role||value.binding!==binding||
   typeof value.payload!=='string'||typeof value.signature!=='string'||
   !/^[a-zA-Z0-9_-]+$/.test(value.payload)||!/^[a-zA-Z0-9_-]{86}$/.test(value.signature))return null;
  const payload=Buffer.from(value.payload,'base64url'),signature=Buffer.from(value.signature,'base64url');
  if(payload.length>backupEvidenceLimit||payload.toString('base64url')!==value.payload||
   signature.length!==64||signature.toString('base64url')!==value.signature||
   !verify(null,signedEvidenceMessage(role,binding,value.payload),key,signature))return null;
  const decoded=new TextDecoder('utf-8',{fatal:true}).decode(payload);
  return (role==='database-backup'?backupAttestationTime(decoded):restoreAttestationTime(decoded))?decoded:null;
 }catch{return null;}
}
