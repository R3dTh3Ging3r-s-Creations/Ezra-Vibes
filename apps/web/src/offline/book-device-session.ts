import { coldOfflineLifecycleEnabled, clearColdDeviceGrant } from './cold-grant-lifecycle';
import { coldGrantStorage } from './cold-grant-storage';
import { probeColdMembers } from '../api/auth/session';
import { captureMemberRequestGeneration } from '../api/auth/request-generation';
import { openOfflineDatabase } from './database';
import { BrowserDeviceKey } from './device-key';
import { DeviceStore } from './device-store';
import { inspectOfflineLease } from './lease';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const unavailable=()=>Error('Offline audiobook access is unavailable');
const encode=(value:ArrayBuffer)=>btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
export type OfflineSetupIssue='browser'|'denied'|'session'|'service'|'response'|'clock'|'lease'|'device-storage'|'manifest';
export class OfflineSetupError extends Error {
 constructor(readonly issue:OfflineSetupIssue){super('Offline audiobook setup unavailable');}
}
class OfflinePreparationThrottled extends Error {
 constructor(readonly delayMs:number){super('Offline preparation status is throttled');}
}
async function requestJson(path:string,profile:string,signal:AbortSignal,method:'GET'|'POST',body?:object,preparation=false){
 if(!uuid.test(profile))throw unavailable();
 const response=await fetch(path,{method,mode:'same-origin',credentials:'same-origin',redirect:'error',cache:'no-store',referrerPolicy:'same-origin',signal,headers:{'X-Expected-Profile-Id':profile,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 if(!response.ok){
  if(preparation&&response.status===429){
   const retry=response.headers.get('Retry-After');
   throw new OfflinePreparationThrottled(retry&&/^[0-9]{1,3}$/.test(retry)?Math.min(60,Math.max(3,Number(retry)))*1000:3000);
  }
  if(method==='GET'||preparation)throw new OfflineSetupError(
   response.status===401||response.status===409?'session':response.status===403||response.status===404?'denied':'service',
  );
  throw unavailable();
 }
 if(!response.body)throw unavailable();
 const reader=response.body.getReader();let size=0,value='';const decoder=new TextDecoder();
 try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.byteLength;if(size>(preparation?32768:8192))throw unavailable();value+=decoder.decode(next.value,{stream:true});}
  signal.throwIfAborted();
  const result:unknown=JSON.parse(value+decoder.decode());
  if(!result||typeof result!=='object'||Array.isArray(result))throw unavailable();
  return result as Record<string,unknown>;
 }finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
}

const post=(path:string,profile:string,signal:AbortSignal,body?:object)=>requestJson(path,profile,signal,'POST',body);
export async function offlineBookAvailability(profile:string,bookId:string,signal:AbortSignal){
 if(!uuid.test(bookId))throw new OfflineSetupError('response');
 const value=await requestJson('/api/offline/books/'+encodeURIComponent(bookId)+'/availability',profile,signal,'GET');
 const fields=Object.keys(value).sort().join(',');
 if(typeof value.available!=='boolean'||(fields!=='available'&&
  (fields!=='available,preparation'||!value.available||value.preparation!=='required')))throw new OfflineSetupError('response');
 return {available:value.available,requiresPreparation:value.preparation==='required'};
}

type PreparationReason='source'|'limit'|'retry';
export interface OfflineBookTransferGroup{id:string;chapters:number;bytes:number}
type PreparationStatus={status:'ready';groups?:OfflineBookTransferGroup[]}|{status:'unavailable';reason:PreparationReason};
function transferGroups(value:unknown):OfflineBookTransferGroup[]{
 if(!Array.isArray(value)||!value.length||value.length>256)throw new OfflineSetupError('response');
 const ids=new Set<string>();let allBytes=0,allChapters=0;
 return value.map((entry:unknown)=>{
  if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new OfflineSetupError('response');
  const {id,chapters,bytes}=entry as Record<string,unknown>;
  if(Object.keys(entry).sort().join(',')!=='bytes,chapters,id'||typeof id!=='string'||!uuid.test(id)||id!==id.toLowerCase()||ids.has(id)||
   typeof chapters!=='number'||!Number.isSafeInteger(chapters)||chapters<1||chapters>1000||
   typeof bytes!=='number'||!Number.isSafeInteger(bytes)||bytes<1)throw new OfflineSetupError('response');
  ids.add(id);allBytes+=bytes;allChapters+=chapters;
  if(!Number.isSafeInteger(allBytes)||!Number.isSafeInteger(allChapters)||allChapters>20000)throw new OfflineSetupError('response');
  return {id,chapters,bytes};
 });
}
const prepUnavailable=(reason:PreparationReason):PreparationStatus=>({status:'unavailable',reason});
const prepPollMs=3000;
const prepDeadlineMs=45*60*1000;
function preparationDelay(ms:number,signal:AbortSignal):Promise<void>{
 return new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const abort=()=>{clearTimeout(timer);reject(signal.reason);};
  const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);
  signal.addEventListener('abort',abort,{once:true});
 });
}

/** Starts or rejoins a bounded, server-owned preparation only after a user
 * selected Download. Leaving the page stops polling, not the worker job. */
export async function waitForOfflineBookPreparation(profile:string,bookId:string,deviceId:string,signal:AbortSignal):Promise<PreparationStatus>{
 if(!uuid.test(profile)||!uuid.test(bookId)||!uuid.test(deviceId))throw new OfflineSetupError('response');
 profile=profile.toLowerCase();bookId=bookId.toLowerCase();deviceId=deviceId.toLowerCase();
 const path='/api/offline/books/'+encodeURIComponent(bookId)+'/preparation';
 const generation=captureMemberRequestGeneration(),started=Date.now(),deadline=AbortSignal.timeout(prepDeadlineMs);
 const requestSignal=AbortSignal.any([signal,deadline]);
 const checkCurrent=()=>{
  signal.throwIfAborted();
  if(generation!==captureMemberRequestGeneration()||rememberedOfflineBookDevice(profile)!==deviceId)throw new OfflineSetupError('session');
 };
 try{
  for(;;){
   checkCurrent();requestSignal.throwIfAborted();
   let value:Record<string,unknown>;
   try{value=await requestJson(path,profile,AbortSignal.any([requestSignal,AbortSignal.timeout(20_000)]),'POST',{deviceId},true);}
   catch(error){
    checkCurrent();
    if(!(error instanceof OfflinePreparationThrottled))throw error;
    await preparationDelay(error.delayMs,requestSignal);continue;
   }
   checkCurrent();requestSignal.throwIfAborted();
   const fields=Object.keys(value).sort().join(',');
   if(fields==='status'&&(value.status==='ready'||value.status==='preparing')){
    if(value.status==='ready')return {status:'ready'};
    await preparationDelay(Date.now()-started>=30_000?10_000:prepPollMs,requestSignal);continue;
   }
   if(fields==='groups,status'&&value.status==='ready')return {status:'ready',groups:transferGroups(value.groups)};
   if(fields==='status'&&value.status==='unavailable')return prepUnavailable('retry');
   if(fields==='reason,status'&&value.status==='unavailable'&&(value.reason==='source'||value.reason==='limit'||value.reason==='retry'))return prepUnavailable(value.reason);
   throw new OfflineSetupError('response');
  }
 }catch(error){
  checkCurrent();
  if(deadline.aborted)return prepUnavailable('retry');
  throw error;
 }
}
export async function offlineBookSigner(profile:string,signal:AbortSignal){
 if(!globalThis.isSecureContext||!globalThis.crypto?.subtle||!globalThis.indexedDB)throw new OfflineSetupError('browser');
 let config:Awaited<ReturnType<typeof requestJson>>;
 try{config=await requestJson('/api/offline/books/device-config',profile,signal,'GET');}
 catch(error){
  signal.throwIfAborted();
  throw error instanceof OfflineSetupError?error:new OfflineSetupError(error instanceof TypeError?'service':'response');
 }
 const publicKey=config.signerPublicKey;
 if(Object.keys(config).sort().join(',')!=='signerPublicKey,version'||config.version!==1||typeof publicKey!=='string'||!/^[-_A-Za-z0-9]{122}$/.test(publicKey))throw new OfflineSetupError('response');
 const bytes=Uint8Array.from(atob(publicKey.replace(/-/g,'+').replace(/_/g,'/')+'=='),char=>char.charCodeAt(0));
 if(bytes.length!==91||encode(bytes.buffer)!==publicKey)throw new OfflineSetupError('response');
 try{return await crypto.subtle.importKey('spki',bytes,{name:'ECDSA',namedCurve:'P-256'},false,['verify']);}
 catch{throw new OfflineSetupError('browser');}
}

const enrollmentKey=(profile:string)=>'ezra-audio:offline-book-device:v1:'+profile.toLowerCase();
export function rememberedOfflineBookDevice(profile:string){
 const id=uuid.test(profile)?localStorage.getItem(enrollmentKey(profile)):null;
 return id&&uuid.test(id)?id.toLowerCase():null;
}

/** Revoke online before dropping the enrollment. Leave the pointer on failure
 * so a retry can complete local cleanup after a successful remote revoke. */
export async function revokeOfflineBookDevice(profile:string,deviceId:string,signal:AbortSignal){
 if(!uuid.test(profile)||!uuid.test(deviceId)||rememberedOfflineBookDevice(profile)!==deviceId)throw unavailable();
 profile=profile.toLowerCase();
 const result=await post('/api/offline/devices/revoke',profile,signal,{deviceId});
 if(Object.keys(result).join(',')!=='ok'||result.ok!==true)throw unavailable();
 signal.throwIfAborted();
 const db=await openOfflineDatabase();
 try{
  const tx=db.transaction(['keys','manifests','chunks','usage','access'],'readwrite');
  const done=new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??unavailable());});
  const prefix=JSON.stringify([deviceId,profile]).slice(0,-1)+',';
  const range=IDBKeyRange.bound(prefix,prefix+'\uffff',false,true);
  tx.objectStore('keys').delete(JSON.stringify([profile,deviceId]));
  tx.objectStore('manifests').delete(range);
  tx.objectStore('chunks').delete(range);
  tx.objectStore('usage').delete(deviceId);
  tx.objectStore('access').delete(deviceId);
  await done;
 }finally{db.close();}
 const clearPointer=()=>{if(rememberedOfflineBookDevice(profile)===deviceId)localStorage.removeItem(enrollmentKey(profile));};
 if(!coldOfflineLifecycleEnabled)clearPointer();
 const channel=new BroadcastChannel('ezra-offline-lock-v1');
 try{channel.postMessage({kind:'lock',deviceId});}finally{channel.close();}
 if(coldOfflineLifecycleEnabled){await clearColdDeviceGrant(profile,deviceId);clearPointer();}
}

async function issueBookLease(profile:string,remembered:string|null,deviceKey:BrowserDeviceKey,signer:CryptoKey,signal:AbortSignal){
 const challenge=remembered?await post('/api/offline/devices/renew',profile,signal,{deviceId:remembered}):
  await post('/api/offline/devices/enroll',profile,signal,{publicKey:encode(await deviceKey.publicKeyBytes())});
 const {deviceId,message}=challenge;
 if(typeof deviceId!=='string'||!uuid.test(deviceId)||(remembered&&deviceId!==remembered)||typeof message!=='string')throw unavailable();
 const signature=await deviceKey.proveChallenge(message,profile,deviceId);
 const {lease}=await post('/api/offline/devices/complete',profile,signal,{deviceId,signature});
 if(typeof lease!=='string'||lease.length>4096)throw new OfflineSetupError('lease');
 const verified=await inspectOfflineLease(lease,signer,profile,deviceId);
 if(verified==='not-yet-valid')throw new OfflineSetupError('clock');
 if(!verified)throw new OfflineSetupError('lease');
 return {deviceId,lease};
}

/** Unexposed setup boundary, not a sign-out coordinator or playback route.
 * Only an already-enrolled, specifically selected browser device is eligible. */
export async function stageColdOfflineBookGrant(options:{
 profileId:string;deviceId:string;personalBrowserConfirmed:boolean;signal:AbortSignal;bookId?:string;renewSameBook?:boolean;
}):Promise<boolean>{
 try{
  const {signal}=options;
  if(!coldOfflineLifecycleEnabled||options.personalBrowserConfirmed!==true||(options.bookId!==undefined&&!uuid.test(options.bookId))||
   !uuid.test(options.profileId)||!uuid.test(options.deviceId))return false;
  const profile=options.profileId.toLowerCase(),deviceId=options.deviceId.toLowerCase();
  const generation=captureMemberRequestGeneration();
  const current=()=>!signal.aborted&&generation===captureMemberRequestGeneration()&&rememberedOfflineBookDevice(profile)===deviceId;
  const matches=async()=>{
   const result=await probeColdMembers(signal);
   return current()&&result.status==='verified'&&result.session.profileId.toLowerCase()===profile;
  };
  if(!current()||!await matches())return false;
  const existing=options.renewSameBook?await coldGrantStorage.read(profile):null;
  if(existing&&(existing.bookId!==options.bookId?.toLowerCase()||existing.binding.deviceId!==deviceId))return false;
  const signer=await offlineBookSigner(profile,signal);
  const deviceKey=await BrowserDeviceKey.load(profile,deviceId);
  const deviceKeyVersion=deviceKey?.version();
  if(!current()||!deviceKey||!deviceKeyVersion||!deviceKey.isBound(profile,deviceId))return false;
  const deviceKeyFingerprint=await deviceKey.fingerprint();
  if(!current())return false;
  const {lease}=await issueBookLease(profile,deviceId,deviceKey,signer,signal);
  // Recheck Members after challenge completion, not just before issuing it.
  // Local publication also rechecks the initiating tab's generation inside
  // the single-slot transaction before the write.
  const retainedKey=await BrowserDeviceKey.load(profile,deviceId);
  if(!retainedKey||retainedKey.version()!==deviceKeyVersion||await retainedKey.fingerprint()!==deviceKeyFingerprint||
   !current()||!await matches())return false;
  return await coldGrantStorage.install(
   {profileId:profile,deviceId,deviceKeyVersion,deviceKeyFingerprint},
   {version:1,profileId:profile,deviceId,deviceKeyVersion,leaseToken:lease,lastObservedAt:Date.now()},
   signer,current,options.bookId?.toLowerCase(),existing??undefined,
  );
 }catch{return false;}
}

export async function openOfflineBookSession(profile:string,signer:CryptoKey,signal:AbortSignal){
 if(!uuid.test(profile))throw unavailable();
 profile=profile.toLowerCase();
 const remembered=rememberedOfflineBookDevice(profile);
 let deviceKey:BrowserDeviceKey|null;
 try{deviceKey=remembered?await BrowserDeviceKey.load(profile,remembered):await BrowserDeviceKey.generate();}
 catch{signal.throwIfAborted();throw new OfflineSetupError('device-storage');}
 if(!deviceKey)throw new OfflineSetupError('device-storage');
 signal.throwIfAborted();
 const {deviceId,lease}=await issueBookLease(profile,remembered,deviceKey,signer,signal);
 signal.throwIfAborted();
 let store:DeviceStore|undefined;
 try{
  if(!remembered){await deviceKey.persist(profile,deviceId);localStorage.setItem(enrollmentKey(profile),deviceId);}
  signal.throwIfAborted();
  store=await DeviceStore.open({deviceId,trustedKey:signer});
  signal.throwIfAborted();await store.unlock(profile,lease);signal.throwIfAborted();
  return {store,deviceId,deviceKey,signer,leaseToken:lease};
 }catch{void store?.close();signal.throwIfAborted();throw new OfflineSetupError('device-storage');}
}

/** Reconnect checks the existing bound device only; it cannot enroll a new
 * device or write the local grant. A missing/revoked device stays unavailable. */
export async function recheckColdOfflineBookDevice(profile:string,deviceId:string,signal:AbortSignal){
 if(rememberedOfflineBookDevice(profile)!==deviceId)return false;
 const generation=captureMemberRequestGeneration();
 const deviceKey=await BrowserDeviceKey.load(profile,deviceId);
 if(!deviceKey?.isBound(profile,deviceId))return false;
 const signer=await offlineBookSigner(profile,signal);
 await issueBookLease(profile,deviceId,deviceKey,signer,signal);
 return !signal.aborted&&generation===captureMemberRequestGeneration()&&rememberedOfflineBookDevice(profile)===deviceId;
}
