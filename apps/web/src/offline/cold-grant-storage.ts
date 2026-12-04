import {parseColdGrantState,type ColdGrantBinding,type ColdGrantState} from './cold-grant';
import {verifyOfflineLease} from './lease';

const database='ezra-cold-grant-v1',storeName='enrollment',active='current';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fingerprint=/^[0-9a-f]{64}$/;
const time=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;

type Snapshot=Readonly<{
 enrollmentId:string;
 binding:ColdGrantBinding;
 grant:ColdGrantState;
 trustedSigner:CryptoKey;
 bookId?:string;
}>;
type Invalidation='cleared'|'already-cleared'|'different-enrollment';

function validBinding(value:ColdGrantBinding):boolean{
 return !!value&&typeof value.profileId==='string'&&uuid.test(value.profileId)&&
 typeof value.deviceId==='string'&&uuid.test(value.deviceId)&&
 typeof value.deviceKeyVersion==='string'&&uuid.test(value.deviceKeyVersion)&&
 typeof value.deviceKeyFingerprint==='string'&&fingerprint.test(value.deviceKeyFingerprint);
}
function sameIdentity(binding:ColdGrantBinding,state:Pick<ColdGrantState,'profileId'|'deviceId'|'deviceKeyVersion'>):boolean{
 return binding.profileId===state.profileId&&binding.deviceId===state.deviceId&&binding.deviceKeyVersion===state.deviceKeyVersion;
}
function sameBinding(a:ColdGrantBinding,b:ColdGrantBinding):boolean{
 return sameIdentity(a,b)&&a.deviceKeyFingerprint===b.deviceKeyFingerprint;
}
function validSigner(key:CryptoKey):boolean{
 return key instanceof CryptoKey&&key.type==='public'&&key.algorithm.name==='ECDSA'&&
 (key.algorithm as EcKeyAlgorithm).namedCurve==='P-256'&&key.usages.length===1&&key.usages[0]==='verify';
}
function readSnapshot(raw:unknown):Snapshot|null{
 if(raw===undefined)return null;
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('Invalid offline enrollment');
 const {enrollmentId,binding,grant,trustedSigner,bookId}=raw as Snapshot;
 const state=parseColdGrantState(grant);
 if(typeof enrollmentId!=='string'||!uuid.test(enrollmentId)||!validBinding(binding)||
  !state||!sameIdentity(binding,state)||!validSigner(trustedSigner)||(bookId!==undefined&&(typeof bookId!=='string'||!uuid.test(bookId))))throw Error('Invalid offline enrollment');
 return {enrollmentId,binding:{profileId:binding.profileId,deviceId:binding.deviceId,
  deviceKeyVersion:binding.deviceKeyVersion,deviceKeyFingerprint:binding.deviceKeyFingerprint},grant:state,trustedSigner,bookId};
}
function open():Promise<IDBDatabase>{
 return new Promise((resolve,reject)=>{
  const request=indexedDB.open(database,1);
  let blocked=false;
  request.onupgradeneeded=()=>{request.result.createObjectStore(storeName);};
  request.onblocked=()=>{blocked=true;reject(Error('Offline enrollment storage blocked'));};
  request.onerror=()=>reject(request.error);
  request.onsuccess=()=>{
   const db=request.result;
   if(blocked){db.close();return;}
   db.onversionchange=()=>db.close();
   resolve(db);
  };
 });
}

async function transact<T>(mode:IDBTransactionMode, action:(value:Snapshot|null,store:IDBObjectStore)=>T):Promise<T>{
 const db=await open();
 try{
  return await new Promise<T>((resolve,reject)=>{
   const transaction=db.transaction(storeName,mode);
   const store=transaction.objectStore(storeName),read=store.get(active);
   let result:T,error:unknown;
   read.onsuccess=()=>{
    try{result=action(readSnapshot(read.result),store);}
    catch(cause){error=cause;transaction.abort();}
   };
   transaction.oncomplete=()=>resolve(result);
   transaction.onabort=()=>reject(error??transaction.error??Error('Offline enrollment transaction aborted'));
  });
 }finally{db.close();}
}

/** Separate v1 store avoids opening/upgrading the currently shipped offline
 * media database. It holds only one explicitly installed cold-grant snapshot,
 * with no history. Install requires a trusted freshly authorized enrollment
 * caller; the adapter does not perform online authorization. Before wiring real
 * sessions, coordinate grant invalidation with the legacy key/access store.
 * No production enrollment or revoke caller uses this adapter yet. */
export const coldGrantStorage={
 readSelectedBook:()=>transact('readonly',value=>value?.bookId?value:null),
 read:(profileId:string)=>transact('readonly',value=>value?.binding.profileId===profileId?value:null),

 async install(binding:ColdGrantBinding,grant:ColdGrantState,trustedSigner:CryptoKey,stillCurrent:()=>boolean=()=>true,bookId?:string,renew?:Snapshot):Promise<boolean>{
  const state=parseColdGrantState(grant), selected={profileId:binding.profileId,deviceId:binding.deviceId,
   deviceKeyVersion:binding.deviceKeyVersion,deviceKeyFingerprint:binding.deviceKeyFingerprint};
  const now=Date.now();
  if(bookId!==undefined&&!uuid.test(bookId))return false;
  if(!state||!validBinding(selected)||!sameIdentity(selected,state)||!validSigner(trustedSigner)||now<state.lastObservedAt)return false;
  const lease=await verifyOfflineLease(state.leaseToken,trustedSigner,selected.profileId,selected.deviceId,now);
  if(!lease)return false;
  return transact('readwrite',(current,store)=>{
   const observedAt=Date.now();
   if(!stillCurrent()||observedAt<now||observedAt>=lease.expiresAt)return false;
   if(current?!renew||!bookId||current.bookId!==bookId||current.enrollmentId!==renew.enrollmentId||
    !sameBinding(current.binding,selected)||current.grant.leaseToken!==renew.grant.leaseToken||
    observedAt<current.grant.lastObservedAt:!!renew)return false;
   store.put({enrollmentId:crypto.randomUUID(),binding:selected,grant:{...state,lastObservedAt:observedAt},trustedSigner,bookId} satisfies Snapshot,active);
   return true;
  });
 },

 compareAndAdvance(snapshot:Snapshot,binding:ColdGrantBinding,expected:ColdGrantState,observedAt:number):Promise<boolean>{
  return transact('readwrite',(current,store)=>{
   const state=parseColdGrantState(expected);
   if(!current||!state||current.enrollmentId!==snapshot.enrollmentId||!sameBinding(current.binding,binding)||
    !sameIdentity(current.binding,state)||current.grant.leaseToken!==state.leaseToken||
    current.grant.lastObservedAt!==state.lastObservedAt||!time(observedAt)||observedAt<current.grant.lastObservedAt)return false;
   store.put({...current,grant:{...current.grant,lastObservedAt:observedAt}},active);
   return true;
  });
 },

 invalidateForMemberDecision(decision:{status:'denied'}|{status:'verified';profileId:string},stillCurrent:()=>boolean):Promise<boolean>{
  return transact('readwrite',(current,store)=>{
   if(!current||!stillCurrent()||(decision.status==='verified'&&current.binding.profileId===decision.profileId))return false;
   store.delete(active);
   return true;
  });
 },

 invalidateForDevice(profileId:string,deviceId:string):Promise<boolean>{
  return transact('readwrite',(current,store)=>{
   if(!current||current.binding.profileId!==profileId||current.binding.deviceId!==deviceId)return false;
   store.delete(active);
   return true;
  });
 },

 invalidate(snapshot:Snapshot,stillCurrent:()=>boolean=()=>true):Promise<Invalidation>{
  return transact('readwrite',(current,store)=>{
   if(!current)return 'already-cleared';
   if(!stillCurrent()||current.enrollmentId!==snapshot.enrollmentId||!sameBinding(current.binding,snapshot.binding))return 'different-enrollment';
   store.delete(active);
   return 'cleared';
  });
 },
};
