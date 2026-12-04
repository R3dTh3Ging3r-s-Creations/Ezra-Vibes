import type {BrowserDeviceKey} from './device-key';
import {verifyOfflineLease,type OfflineLease} from './lease';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fingerprint=/^[0-9a-f]{64}$/;
const time=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;

export type ColdGrantBinding=Readonly<{
 profileId:string;
 deviceId:string;
 deviceKeyVersion:string;
 deviceKeyFingerprint:string;
}>;
export type ColdGrantState=Readonly<{
 version:1;
 profileId:string;
 deviceId:string;
 deviceKeyVersion:string;
 leaseToken:string;
 lastObservedAt:number;
}>;
type BoundKey=Pick<BrowserDeviceKey,'isBound'|'version'|'fingerprint'>;
type ColdGrantResult={status:'locked'}|{status:'verified';lease:OfflineLease};

export function parseColdGrantState(input:unknown):ColdGrantState|null{
 if(!input||typeof input!=='object'||Array.isArray(input))return null;
 const record=input as Record<string,unknown>;
 if(Object.keys(record).sort().join(',')!=='deviceId,deviceKeyVersion,lastObservedAt,leaseToken,profileId,version')return null;
 if(record.version!==1||
  typeof record.profileId!=='string'||!uuid.test(record.profileId)||
  typeof record.deviceId!=='string'||!uuid.test(record.deviceId)||
  typeof record.deviceKeyVersion!=='string'||!uuid.test(record.deviceKeyVersion)||
  typeof record.leaseToken!=='string'||record.leaseToken.length===0||record.leaseToken.length>4096||
  !time(record.lastObservedAt))return null;
 return {version:1,profileId:record.profileId,deviceId:record.deviceId,deviceKeyVersion:record.deviceKeyVersion,
  leaseToken:record.leaseToken,lastObservedAt:record.lastObservedAt};
}

/** A cold launch begins locked. This validates one explicit personal-browser
 * binding selected outside the grant record. The verifier must already be
 * trusted from online enrollment, and the key loader must verify the locally
 * bound non-exportable key. There is no storage, session or service worker
 * integration here.
 *
 * Before exposing a lease, the persistence adapter must durably compare the
 * entire expected grant and current enrolled binding and advance the clock
 * floor in one transaction. A replaced/revoked grant or write failure locks.
 * A checked expired attempt also advances the floor to prevent a later
 * rollback from treating the same lease as current. This is not trusted
 * wall time or protection from someone who controls local browser storage.
 */
export async function verifyColdOfflineGrant(options:{
 stored:unknown;
 binding:ColdGrantBinding|null;
 trustedSigner:CryptoKey|null;
 loadBoundKey:(profileId:string,deviceId:string)=>Promise<BoundKey|null>;
 compareAndAdvance:(binding:ColdGrantBinding,expected:ColdGrantState,observedAt:number)=>Promise<boolean>;
 now?:()=>number;
}):Promise<ColdGrantResult>{
 const locked={status:'locked'} as const;
 try{
  const stored=parseColdGrantState(options.stored), binding=options.binding&&{...options.binding}, signer=options.trustedSigner;
  if(!stored||!binding||!signer||
   stored.profileId!==binding.profileId||stored.deviceId!==binding.deviceId||
   stored.deviceKeyVersion!==binding.deviceKeyVersion||!fingerprint.test(binding.deviceKeyFingerprint))return locked;
  const clock=options.now??Date.now;
  const start=clock();
  if(!time(start)||start<stored.lastObservedAt)return locked;
  const key=await options.loadBoundKey(binding.profileId,binding.deviceId);
  if(!key||!key.isBound(binding.profileId,binding.deviceId)||key.version()!==binding.deviceKeyVersion||
   await key.fingerprint()!==binding.deviceKeyFingerprint)return locked;
  const now=clock();
  if(!time(now)||now<start)return locked;
  const lease=await verifyOfflineLease(stored.leaseToken,signer,binding.profileId,binding.deviceId,now);
  if(await options.compareAndAdvance(binding,stored,now)!==true||!lease)return locked;
  const finish=clock();
  if(!time(finish)||finish<now)return locked;
  if(finish>=lease.expiresAt){
   // An expiry noticed while a write was in flight must not be revived after
   // rollback either. A competing change still leaves this launch locked.
   await options.compareAndAdvance(binding,{...stored,lastObservedAt:now},finish);
   return locked;
  }
  return {status:'verified',lease};
 }catch{return locked;}
}
