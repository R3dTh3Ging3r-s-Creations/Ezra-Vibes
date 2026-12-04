import {constants,type Stats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname} from 'node:path';
import type {ProviderPolicy} from './provider-policy.js';

type ProviderState='disabled'|'ready'|'credentials-required'|'unavailable';
export type ProviderStatus=Readonly<{enabled:false;musicbrainz:'disabled';acoustid:'disabled';connectivity:'disabled';lookupAvailable:false;fingerprintAvailable:false}>|
 Readonly<{enabled:true;musicbrainz:'ready'|'unavailable';acoustid:ProviderState;connectivity:'not-verified';lookupAvailable:false;fingerprintAvailable:false}>;
export function disabledProviderStatus():ProviderStatus{
 return {enabled:false,musicbrainz:'disabled',acoustid:'disabled',connectivity:'disabled',lookupAvailable:false,fingerprintAvailable:false};
}
const unavailable=()=>new Error('Provider work unavailable');
const protectedCredentialUnavailable=()=>new Error('Protected provider credential unavailable');
const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mode===b.mode&&a.uid===b.uid&&a.nlink===b.nlink&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
/** Open a startup-pinned API-owned private file, never an HTTP-supplied reference. */
async function readProtectedKey(path:string):Promise<Buffer|undefined>{
 let handle:Awaited<ReturnType<typeof open>>|undefined;
 const bytes=Buffer.alloc(257);
 try{
  const uid=process.getuid?.();if(process.platform!=='linux'||uid===undefined)throw protectedCredentialUnavailable();
  let parent=dirname(path),writableAncestor=false;
  while(true){
   const stat=await lstat(parent);
   if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(parent)!==parent||(stat.uid!==0&&stat.uid!==uid))throw protectedCredentialUnavailable();
   // A private ancestor prevents other users from reaching writable descendants.
   if(stat.uid===uid&&(stat.mode&0o077)===0)writableAncestor=false;
   if((stat.mode&0o022)!==0)writableAncestor=true;
   const next=dirname(parent);if(next===parent)break;parent=next;
  }
  if(writableAncestor)throw protectedCredentialUnavailable();
  const parentStat=await lstat(dirname(path));
  if((parentStat.mode&0o077)!==0||parentStat.uid!==uid)throw protectedCredentialUnavailable();
  handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const before=await handle.stat();
  if(!before.isFile()||before.size>256||before.nlink!==1||![0o400,0o600].includes(before.mode&0o7777)||before.uid!==uid||await realpath(path)!==path)throw protectedCredentialUnavailable();
  let size=0;
  while(size<bytes.length){const part=await handle.read(bytes,size,bytes.length-size,size);if(!part.bytesRead)break;size+=part.bytesRead;}
  if(size!==before.size||!same(before,await handle.stat())||!same(before,await lstat(path)))throw protectedCredentialUnavailable();
  if(size&&bytes[size-1]===10){size--;if(size&&bytes[size-1]===13)size--;}
  if(!size)return undefined;
  if(size<8||size>128||!bytes.subarray(0,size).every(byte=>byte>=48&&byte<=57||byte>=65&&byte<=90||byte>=97&&byte<=122))throw protectedCredentialUnavailable();
  return Buffer.from(bytes.subarray(0,size));
 }catch{throw protectedCredentialUnavailable();}
 finally{bytes.fill(0);await handle?.close().catch(()=>{});}
}

type CredentialLease=({provider:'musicbrainz';userAgent:string}|{provider:'acoustid';key:Buffer})&{signal:AbortSignal};
type ActiveLease={controller:AbortController;done:Promise<void>};
/** Local credential generation only. This is not a transport or shared quota broker.
 * No timer, worker or provider request starts until a trusted caller explicitly works.
 */
export class ProviderConfiguration{
 readonly #policy:ProviderPolicy;
 #key:Buffer|undefined;
 #suspended=false;
 #closed=false;
 #active=new Set<ActiveLease>();
 #reconnecting:Promise<ProviderStatus>|undefined;
 private constructor(policy:ProviderPolicy,key?:Buffer){this.#policy=policy;this.#key=key;}
 static async open(policy:ProviderPolicy){
  const key=policy.enabled&&policy.acoustid?await readProtectedKey(policy.acoustid.keyFile):undefined;
  return new ProviderConfiguration(policy,key);
 }
 status():ProviderStatus{
  if(!this.#policy.enabled)return disabledProviderStatus();
  const blocked=this.#closed||this.#suspended;
  return {enabled:true,musicbrainz:blocked?'unavailable':'ready',
   acoustid:!this.#policy.allowFingerprint?'disabled':blocked?'unavailable':this.#key?'ready':'credentials-required',
   connectivity:'not-verified',lookupAvailable:false,fingerprintAvailable:false};
 }
 /** Server-only callback: future reviewed transport must also acquire shared admission. */
 async withCredentialLease<T>(input:{provider:'musicbrainz'|'acoustid';signal:AbortSignal},work:(lease:CredentialLease)=>Promise<T>):Promise<T>{
  const policy=this.#policy;
  if(!policy.enabled||this.#closed||this.#suspended||input.signal.aborted||input.provider==='acoustid'&&(!policy.allowFingerprint||!this.#key))throw unavailable();
  const controller=new AbortController(),signal=AbortSignal.any([controller.signal,input.signal]);
  const key=input.provider==='acoustid'&&this.#key?Buffer.from(this.#key):undefined;
  let finish=()=>{};const done=new Promise<void>(resolve=>{finish=resolve;}),active={controller,done};this.#active.add(active);
  try{
   const lease:CredentialLease=input.provider==='musicbrainz'?{provider:'musicbrainz',userAgent:policy.musicbrainz.userAgent,signal}:key?{provider:'acoustid',key,signal}:(()=>{throw unavailable();})();
   const result=await work(lease);if(signal.aborted)throw unavailable();return result;
  }catch{throw unavailable();}
  finally{key?.fill(0);this.#active.delete(active);finish();}
 }
 async #drain():Promise<boolean>{
  const active=[...this.#active];if(!active.length)return true;
  for(const lease of active)lease.controller.abort();
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([Promise.all(active.map(lease=>lease.done)).then(()=>true),new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),1000);})]);}
  finally{if(timer)clearTimeout(timer);}
 }
 async #reload():Promise<ProviderStatus>{
  this.#suspended=true;this.#key?.fill(0);this.#key=undefined;
  if(!await this.#drain()||this.#closed)return this.status();
  try{if(this.#policy.enabled&&this.#policy.acoustid)this.#key=await readProtectedKey(this.#policy.acoustid.keyFile);this.#suspended=false;}
  catch{/* Keep the local generation suspended; no filesystem diagnostics escape. */}
  return this.status();
 }
 reconnect():Promise<ProviderStatus>{
  if(!this.#policy.enabled||this.#closed)return Promise.resolve(this.status());
  if(this.#reconnecting)return this.#reconnecting;
  this.#reconnecting=this.#reload().finally(()=>{this.#reconnecting=undefined;});return this.#reconnecting;
 }
 #clearKey(){this.#key?.fill(0);this.#key=undefined;}
 async close():Promise<void>{
  this.#closed=true;this.#suspended=true;this.#clearKey();
  await this.#drain();await this.#reconnecting;this.#clearKey();
 }
}
export const openProviderConfiguration=(policy:ProviderPolicy)=>ProviderConfiguration.open(policy);
