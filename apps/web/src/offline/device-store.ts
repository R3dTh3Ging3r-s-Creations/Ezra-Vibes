import {verifyOfflineLease,type OfflineLease} from './lease';
import {inspectDownloadManifestForRemoval,verifyDownloadManifest} from './download-manifest';
import {BrowserDeviceKey} from './device-key';
import {openOfflineDatabase} from './database';
import {ChunkBytesCandidate,chunkPointer,type ChunkPointer,type ChunkScope} from './chunk-bytes-candidate';

export interface OfflineChunk { size:number; sha256:string }
export interface OfflinePart { id:string; chunks:OfflineChunk[] }
export interface OfflineBookGroup {bookId:string;revision:string;index:number;total:number}
export interface OfflineSelection { id:string; kind:'track'|'book'; parts:OfflinePart[]; group?:OfflineBookGroup }
export interface OfflineSelectionSummary {id:string;kind:'track'|'book';state:'staging'|'ready'|'expired';bytes:number;revision:string;groupProgress?:{ready:number;total:number}}
export interface OfflineRepairPreview {selectionId:string;reason:'structurally-consistent'|'not-found'|'invalid-signature'|'orphan-chunks'|'unexpected-chunks'|'incomplete';storedBytes:number;chunkCount:number;missingChunks:number;unexpectedChunks:number}
type Manifest={key:string;device:string;profile:string;spec:OfflineSelection;token:string;state:'staging'|'ready';manifestBytes:number};
type SignedGroup={manifest:Manifest;issuedAt:number;expiresAt:number;valid:boolean};
type GroupFamily={observed:SignedGroup[];groups:SignedGroup[];ready:SignedGroup[];total:number};
type ChunkBytes=ArrayBuffer|Blob;
type StoredChunk={key:string;device:string;profile:string;data:ChunkBytes|ChunkPointer;revision:string};
const reader=new ChunkBytesCandidate();
function chunkScope([device,profile,selection,part,index]:[string,string,string,string,number]):ChunkScope{
 return {device,profile,selection,part,index};
}
function chunkSize(value:unknown,scope:ChunkScope){return value instanceof ArrayBuffer?value.byteLength:value instanceof Blob?value.size:chunkPointer(scope,value)?.size??-1;}
async function verifiedBytes(value:StoredChunk['data'],scope:ChunkScope,expected:OfflineChunk,signal?:AbortSignal):Promise<ChunkBytes|null>{
 if(value instanceof ArrayBuffer||value instanceof Blob)return chunkSize(value,scope)===expected.size&&await hash(value)===expected.sha256?value:null;
 const pointer=chunkPointer(scope,value);
 return pointer?reader.read(scope,pointer,expected,signal):null;
}
type Usage={key:string;bytes:number;manifestBytes:number;manifestCount:number};
type AuthState={profile:string;generation:number;epoch:number;keyVersion:string;fingerprint:string};
const DEFAULT_CAP=10*1024*1024*1024, MAX_CHUNK=4*1024*1024, MAX_MANIFEST_BYTES=16*1024*1024, MAX_MANIFESTS=1000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key=(...parts:(string|number)[])=>JSON.stringify(parts);
function request<T>(value:IDBRequest<T>):Promise<T>{return new Promise((resolve,reject)=>{value.onsuccess=()=>resolve(value.result);value.onerror=()=>reject(value.error);});}
function completed(tx:IDBTransaction):Promise<void>{const done=new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??new DOMException('Storage transaction aborted','AbortError'));tx.onerror=()=>{};});void done.catch(()=>{});return done;}
function cancelTransaction(tx:IDBTransaction,signal?:AbortSignal):()=>void{
 const cancel=()=>{try{tx.abort();}catch{}};if(signal?.aborted)cancel();else signal?.addEventListener('abort',cancel,{once:true});return()=>signal?.removeEventListener('abort',cancel);
}
function quota():never{throw new DOMException('Device download storage is full. Remove a download or change the device limit.','QuotaExceededError');}
function denseArray(value:unknown[]):boolean{
 let count=0;
 for(const name in value){if(!Object.prototype.hasOwnProperty.call(value,name))continue;if(++count>value.length||!(/^(0|[1-9][0-9]*)$/).test(name)||Number(name)>=value.length)return false;}
 return count===value.length;
}
export function validateOfflineSelection(spec:OfflineSelection):OfflineSelection{
 if(!spec||typeof spec!=='object'||Array.isArray(spec)||!['id,kind,parts','group,id,kind,parts'].includes(Object.keys(spec).sort().join(','))||!uuid.test(spec.id)||(spec.kind!=='track'&&spec.kind!=='book')||!Array.isArray(spec.parts)||!spec.parts.length||spec.parts.length>1000||(spec.kind==='track'&&spec.parts.length!==1))throw Error('Invalid offline selection');
 let group:OfflineBookGroup|undefined;
 if('group' in spec){
  const v=spec.group;
  if(spec.kind!=='book'||!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!=='bookId,index,revision,total'||
    typeof v.bookId!=='string'||!uuid.test(v.bookId)||spec.id.toLowerCase()===v.bookId.toLowerCase()||
    typeof v.revision!=='string'||!/^[a-f0-9]{64}$/.test(v.revision)||
    !Number.isSafeInteger(v.index)||!Number.isSafeInteger(v.total)||v.total<1||v.total>1000||v.index<0||v.index>=v.total)throw Error('Invalid offline book group');
  group={bookId:v.bookId.toLowerCase(),revision:v.revision,index:v.index,total:v.total};
 }
 if(!denseArray(spec.parts))throw Error('Invalid offline selection');
 let count=0,total=0;const ids=new Set<string>();
 const parts=spec.parts.map(part=>{
  if(!part||typeof part!=='object'||Array.isArray(part)||Object.keys(part).sort().join(',')!=='chunks,id'||!uuid.test(part.id)||ids.has(part.id.toLowerCase())||!Array.isArray(part.chunks)||!part.chunks.length||part.chunks.length>10000-count||group&&part.chunks.length>512)throw Error('Invalid offline part');
  if(!denseArray(part.chunks))throw Error('Invalid offline chunk');
  ids.add(part.id.toLowerCase());
  const chunks=part.chunks.map(chunk=>{
   if(!chunk||typeof chunk!=='object'||Array.isArray(chunk)||Object.keys(chunk).sort().join(',')!=='sha256,size'||!Number.isSafeInteger(chunk.size)||chunk.size<1||chunk.size>MAX_CHUNK||typeof chunk.sha256!=='string'||!(/^[a-f0-9]{64}$/).test(chunk.sha256))throw Error('Invalid offline chunk');
   count++;total+=chunk.size;if(count>10000||!Number.isSafeInteger(total))throw Error('Offline selection too large');
   return {size:chunk.size,sha256:chunk.sha256};
  });
  return {id:part.id.toLowerCase(),chunks};
 });
 return {id:spec.id.toLowerCase(),kind:spec.kind,parts,...(group?{group}:{})};
}
async function hash(value:ChunkBytes|Uint8Array):Promise<string>{
 const bytes=value instanceof Blob?await value.arrayBuffer():value instanceof ArrayBuffer?value:new Uint8Array(value).buffer;
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
}
/** Only the contiguous ready prefix of one signed revision is playable. */
function selectGroupedBook(signed:SignedGroup[]):GroupFamily|null{
 const byRevision=new Map<string,SignedGroup[]>();
 for(const item of signed){
  const revision=item.manifest.spec.group!.revision;
  const existing=byRevision.get(revision);if(existing)existing.push(item);else byRevision.set(revision,[item]);
 }
 const choices:Array<GroupFamily&{issuedAt:number}>=[];
 for(const groups of byRevision.values()){
  groups.sort((a,b)=>a.manifest.spec.group!.index-b.manifest.spec.group!.index);
  const total=groups[0]!.manifest.spec.group!.total,indices=new Set<number>(),parts=new Set<string>();
  let malformed=false;
  for(const {manifest} of groups){
   const group=manifest.spec.group!;
   if(group.total!==total||indices.has(group.index)){malformed=true;break;}
   indices.add(group.index);
   for(const part of manifest.spec.parts){if(parts.has(part.id)){malformed=true;break;}parts.add(part.id);}
   if(malformed)break;
  }
  if(malformed)continue;
  const ready:SignedGroup[]=[];
  for(const item of groups){
   if(item.manifest.spec.group!.index!==ready.length||item.manifest.state!=='ready'||!item.valid)break;
   ready.push(item);
  }
  choices.push({observed:signed,groups,ready,total,issuedAt:Math.max(...groups.map(group=>group.issuedAt))});
 }
 choices.sort((a,b)=>Number(b.ready.length===b.total)-Number(a.ready.length===a.total)||b.issuedAt-a.issuedAt||b.ready.length-a.ready.length);
 return choices[0]??null;
}
function groupRevision(family:GroupFamily):Promise<string>{
 return hash(new TextEncoder().encode(JSON.stringify(family.observed.map(item=>[item.manifest.spec.id,item.manifest.token]).sort(([a],[b])=>a!.localeCompare(b!)))));
}
function validManifest(value:Manifest|undefined,recordKey:string,device:string,profile:string):value is Manifest{
 try{
  if(!value||value.key!==recordKey||value.device!==device||value.profile!==profile||(value.state!=='staging'&&value.state!=='ready')||typeof value.token!=='string'||value.token.length>2*1024*1024||!Number.isSafeInteger(value.manifestBytes)||value.manifestBytes<1)return false;
  const spec=validateOfflineSelection(value.spec),encoded=JSON.stringify(spec);
  return encoded===JSON.stringify(value.spec)&&new TextEncoder().encode(JSON.stringify({spec,token:value.token})).byteLength===value.manifestBytes;
 }catch{return false;}
}

/** Local foundation only: no route, service worker or public offline player is
 * wired yet. Data is scoped by profile/device; browser storage is not a
 * security boundary against the device owner or same-origin scripts. */
export class DeviceStore {
 private lease:OfflineLease|null=null;
 private leaseToken:string|null=null;
 private deviceKey:BrowserDeviceKey|null=null;
 private keyVersion:string|null=null;
 private keyFingerprint:string|null=null;
 private epoch=0;
 private generation=0;
 private accessController=new AbortController();
 private readonly transactions=new Set<IDBTransaction>();
 private readonly channel:BroadcastChannel;
 private pendingLock:Promise<void>=Promise.resolve();
 private constructor(private readonly db:IDBDatabase,private readonly deviceId:string,private readonly trustedKey:CryptoKey,private readonly capBytes:number){
  this.channel=new BroadcastChannel('ezra-offline-lock-v1');this.channel.onmessage=event=>{if(event.data?.deviceId===this.deviceId&&event.data?.kind==='lock')this.invalidate();};
 }
 static async open(options:{deviceId:string;trustedKey:CryptoKey;capBytes?:number}):Promise<DeviceStore>{
  const cap=options.capBytes??DEFAULT_CAP;
  if(!uuid.test(options.deviceId)||!Number.isSafeInteger(cap)||cap<1)throw Error('Invalid device storage configuration');
  if(cap>DEFAULT_CAP){const estimate=await navigator.storage?.estimate?.().catch(()=>undefined);if(!estimate||!Number.isFinite(estimate.quota)||cap>estimate.quota!)throw Error('The device storage estimate does not support that limit');}
  if(typeof BroadcastChannel==='undefined')throw Error('Offline locking unavailable');
  const db=await openOfflineDatabase();db.onversionchange=()=>db.close();
  return new DeviceStore(db,options.deviceId.toLowerCase(),options.trustedKey,cap);
 }
 async unlock(profileId:string,token:string):Promise<void>{
  this.invalidate();await this.pendingLock;const version=this.generation;
  const lease=await verifyOfflineLease(token,this.trustedKey,profileId,this.deviceId);
  const deviceKey=await BrowserDeviceKey.load(profileId,this.deviceId),keyVersion=deviceKey?.version(),fingerprint=await deviceKey?.fingerprint();
  if(version!==this.generation||!lease||!deviceKey||!keyVersion||!fingerprint)throw Error('Offline access is locked');
  const tx=this.db.transaction(['access','keys'],'readwrite'),done=completed(tx),access=tx.objectStore('access');
  const readKey=tx.objectStore('keys').get(key(profileId.toLowerCase(),this.deviceId)),readAccess=access.get(this.deviceId);
  let epoch=0;
  // Issue dependent writes inside the IDB request callback. Some browsers
  // deactivate a transaction before the Promise continuation runs.
  readAccess.onsuccess=()=>{
   const entry=readKey.result as {keyVersion?:string;fingerprint?:string}|undefined;
   const state=readAccess.result as {device:string;epoch:number}|undefined;
   if(version!==this.generation||!entry||entry.keyVersion!==keyVersion||entry.fingerprint!==fingerprint||
      (state&&(!Number.isSafeInteger(state.epoch)||state.epoch<0))){tx.abort();return;}
   epoch=state?.epoch??0;
   if(!state)access.add({device:this.deviceId,epoch});
  };
  await done;
  if(version!==this.generation)throw Error('Offline access is locked');
  this.lease=lease;this.leaseToken=token;this.deviceKey=deviceKey;this.keyVersion=keyVersion;this.keyFingerprint=fingerprint;this.epoch=epoch;this.accessController=new AbortController();
 }
 private invalidate():void{this.accessController.abort();++this.generation;this.lease=null;this.leaseToken=null;this.deviceKey=null;this.keyVersion=null;this.keyFingerprint=null;for(const tx of this.transactions){try{tx.abort();}catch{}}}
 lock():Promise<void>{
  this.invalidate();
  const operation=this.pendingLock.then(async()=>{
   const tx=this.db.transaction('access','readwrite'),done=completed(tx),store=tx.objectStore('access'),read=store.get(this.deviceId);
   read.onsuccess=()=>{
    const current=read.result as {device:string;epoch:number}|undefined;
    if(current&&(!Number.isSafeInteger(current.epoch)||current.epoch<0||current.epoch>=Number.MAX_SAFE_INTEGER)){tx.abort();return;}
    store.put({device:this.deviceId,epoch:(current?.epoch??0)+1});
   };
   await done;
  });
  this.pendingLock=operation;void operation.catch(()=>{});this.channel.postMessage({kind:'lock',deviceId:this.deviceId});return operation;
 }
 close():Promise<void>{this.lock();this.channel.close();const closed=this.pendingLock.finally(()=>this.db.close());void closed.catch(()=>{});return closed;}
 private transaction(stores:string|string[],mode:IDBTransactionMode):IDBTransaction{
  const names=Array.isArray(stores)?stores:[stores];const tx=this.db.transaction([...new Set([...names,'access','keys'])],mode);this.transactions.add(tx);
  const remove=()=>this.transactions.delete(tx);tx.addEventListener('complete',remove,{once:true});tx.addEventListener('abort',remove,{once:true});return tx;
 }
 private active():AuthState|null{
  if(!this.lease||Date.now()<this.lease.issuedAt||Date.now()>=this.lease.expiresAt){if(this.lease)this.lock();return null;}
  if(!this.deviceKey||!this.keyVersion||!this.keyFingerprint)return null;
  return {profile:this.lease.profileId,generation:this.generation,epoch:this.epoch,keyVersion:this.keyVersion,fingerprint:this.keyFingerprint};
 }
 private still(value:{profile:string;generation:number}):boolean{const current=this.active();return !!current&&current.profile===value.profile&&current.generation===value.generation;}
 private async check(tx:IDBTransaction,auth:AuthState):Promise<void>{
  const state=await request(tx.objectStore('access').get(this.deviceId)) as {epoch?:number}|undefined,entry=await request(tx.objectStore('keys').get(key(auth.profile,this.deviceId))) as {keyVersion?:string;fingerprint?:string}|undefined;
  if(!this.still(auth)||state?.epoch!==auth.epoch||entry?.keyVersion!==auth.keyVersion||entry?.fingerprint!==auth.fingerprint)throw Error('Offline access is locked');
 }
 private async revalidateKey(auth:AuthState):Promise<void>{
  const key=await BrowserDeviceKey.load(auth.profile,this.deviceId);
  if(!key||key.version()!==auth.keyVersion||await key.fingerprint()!==auth.fingerprint||!this.still(auth))throw Error('Offline access is locked');
 }
 private async authorizeManifest(selectionId:string,auth:AuthState):Promise<{manifest:Manifest;expiresAt:number}>{
  const recordKey=this.manifestKey(auth.profile,selectionId),tx=this.transaction('manifests','readonly'),done=completed(tx);await this.check(tx,auth);
  const value=await request(tx.objectStore('manifests').get(recordKey)) as Manifest|undefined;await done;
  const deviceKey=this.deviceKey,lease=this.leaseToken;
  if(!validManifest(value,recordKey,this.deviceId,auth.profile)||!deviceKey||!lease)throw Error('Offline selection requires maintenance');
  const proof=await verifyDownloadManifest(value.token,lease,this.trustedKey,deviceKey,auth.profile,this.deviceId);
  if(!proof||JSON.stringify(proof.selection)!==JSON.stringify(value.spec)||!this.still(auth))throw Error('Offline selection requires maintenance');
  return {manifest:value,expiresAt:proof.expiresAt};
 }
 private required(){const value=this.active();if(!value)throw Error('Offline access is locked');return value;}
 /** Aborts when this store locks, switches profiles or receives a peer lock. */
 accessSignal(expectedProfile?:string):AbortSignal{const auth=this.required();if(expectedProfile!==undefined&&(!uuid.test(expectedProfile)||auth.profile!==expectedProfile.toLowerCase()))throw Error('Offline access is locked');return this.accessController.signal;}
 /** Diagnostic only. This bounded snapshot is never authority to delete or
  * adjust quota. All profiles' identifiers stay inside this method. */
 async previewRepair(selectionId:string):Promise<OfflineRepairPreview>{
  const auth=this.required();if(!uuid.test(selectionId))throw Error('Invalid selection');selectionId=selectionId.toLowerCase();await this.revalidateKey(auth);
  const tx=this.transaction(['manifests','chunks','usage'],'readonly'),done=completed(tx),started=performance.now(),allManifests:Manifest[]=[];
  const checkTime=()=>{if(performance.now()-started>2000)throw Error('Device storage requires maintenance');};
  try{
   await this.check(tx,auth);
   await new Promise<void>((resolve,reject)=>{let count=0;const cursor=tx.objectStore('manifests').openCursor();cursor.onerror=()=>reject(cursor.error);cursor.onsuccess=()=>{try{checkTime();const row=cursor.result;if(!row){resolve();return;}if(++count>4000)throw Error('Device storage requires maintenance');const item=row.value as Manifest;if(!item||typeof item.device!=='string'||!uuid.test(item.device)||item.device!==item.device.toLowerCase()||typeof item.profile!=='string'||!uuid.test(item.profile)||item.profile!==item.profile.toLowerCase()||!validManifest(item,String(row.primaryKey),item.device,item.profile)||item.key!==key(item.device,item.profile,item.spec.id))throw Error('Device storage requires maintenance');if(item.device===this.deviceId)allManifests.push(item);row.continue();}catch(error){try{tx.abort();}catch{}reject(error);}};});
   if(allManifests.length>MAX_MANIFESTS)throw Error('Device storage requires maintenance');let metadataBytes=0;for(const item of allManifests){metadataBytes+=item.manifestBytes;if(metadataBytes>MAX_MANIFEST_BYTES)throw Error('Device storage requires maintenance');}
   const target=allManifests.find(item=>item.profile===auth.profile&&item.spec.id===selectionId),expected=new Map<string,number>();if(target)for(const part of target.spec.parts)for(const [index,chunk] of part.chunks.entries())expected.set(this.chunkKey(auth.profile,selectionId,part.id,index),chunk.size);
   let actualBytes=0,storedBytes=0,chunkCount=0,unexpectedChunks=0;const found=new Set<string>();
   await new Promise<void>((resolve,reject)=>{let count=0;const cursor=tx.objectStore('chunks').openCursor();cursor.onerror=()=>reject(cursor.error);cursor.onsuccess=()=>{try{checkTime();const row=cursor.result;if(!row){resolve();return;}if(++count>20000)throw Error('Device storage requires maintenance');const item=row.value as StoredChunk;let parts:unknown;try{parts=JSON.parse(String(row.primaryKey));}catch{throw Error('Device storage requires maintenance');}if(!Array.isArray(parts)||parts.length!==5||JSON.stringify(parts)!==row.primaryKey||!parts.slice(0,4).every(value=>typeof value==='string'&&uuid.test(value)&&value===value.toLowerCase())||!Number.isSafeInteger(parts[4])||parts[4]<0||parts[4]>=10000||!item||item.key!==row.primaryKey||item.device!==parts[0]||item.profile!==parts[1]||chunkSize(item.data,chunkScope(parts as [string,string,string,string,number]))<1||chunkSize(item.data,chunkScope(parts as [string,string,string,string,number]))>MAX_CHUNK||typeof item.revision!=='string'||!uuid.test(item.revision))throw Error('Device storage requires maintenance');if(item.device===this.deviceId){actualBytes+=chunkSize(item.data,chunkScope(parts as [string,string,string,string,number]));if(!Number.isSafeInteger(actualBytes))throw Error('Device storage requires maintenance');if(item.profile===auth.profile&&parts[2]===selectionId){chunkCount++;storedBytes+=chunkSize(item.data,chunkScope(parts as [string,string,string,string,number]));const expectedSize=expected.get(item.key);if(expectedSize!==chunkSize(item.data,chunkScope(parts as [string,string,string,string,number])))unexpectedChunks++;else found.add(item.key);}}row.continue();}catch(error){try{tx.abort();}catch{}reject(error);}};});
   const account=await request(tx.objectStore('usage').get(this.deviceId)) as Usage|undefined;if((!account&&(actualBytes!==0||allManifests.length!==0))||(account&&(account.key!==this.deviceId||!Number.isSafeInteger(account.bytes)||account.bytes!==actualBytes||!Number.isSafeInteger(account.manifestBytes)||account.manifestBytes!==metadataBytes||account.manifestCount!==allManifests.length)))throw Error('Device storage requires maintenance');await this.check(tx,auth);await done;
   const deviceKey=this.deviceKey,lease=this.leaseToken;if(!deviceKey||!lease||!this.still(auth))throw Error('Offline access is locked');const inspection=target?await inspectDownloadManifestForRemoval(target.token,lease,this.trustedKey,deviceKey,auth.profile,this.deviceId):null;if(!this.still(auth))throw Error('Offline access is locked');const guard=this.transaction('manifests','readonly'),guardDone=completed(guard);await this.check(guard,auth);const now=await request(guard.objectStore('manifests').get(this.manifestKey(auth.profile,selectionId))) as Manifest|undefined;if(target?(!validManifest(now,target.key,this.deviceId,auth.profile)||now.token!==target.token||JSON.stringify(now.spec)!==JSON.stringify(target.spec)||now.state!==target.state):!!now)throw Error('Offline selections changed');await this.check(guard,auth);await guardDone;if(!this.still(auth))throw Error('Offline access is locked');
   const missingChunks=expected.size-found.size,reason:OfflineRepairPreview['reason']=!target?(chunkCount?'orphan-chunks':'not-found'):!inspection||JSON.stringify(inspection.selection)!==JSON.stringify(target.spec)?'invalid-signature':unexpectedChunks?'unexpected-chunks':missingChunks?'incomplete':'structurally-consistent';return {selectionId,reason,storedBytes,chunkCount,missingChunks,unexpectedChunks};
  }catch(error){try{tx.abort();}catch{}await done.catch(()=>{});throw error;}
 }
 private manifestKey(profile:string,id:string){return key(this.deviceId,profile,id.toLowerCase());}
 private chunkKey(profile:string,id:string,part:string,index:number){return key(this.deviceId,profile,id.toLowerCase(),part.toLowerCase(),index);}
 /** Reattach only an exact, still-signed selection from this device/profile. */
 async resumeManifest(selectionId:string,expectedProfile:string):Promise<{token:string;selection:OfflineSelection;ready:boolean}|null>{
  const auth=this.required();
  if(!uuid.test(selectionId)||!uuid.test(expectedProfile)||auth.profile!==expectedProfile.toLowerCase())throw Error('Offline access is locked');
  await this.revalidateKey(auth);
  const recordKey=this.manifestKey(auth.profile,selectionId),read=this.transaction('manifests','readonly'),done=completed(read);await this.check(read,auth);
  const value=await request(read.objectStore('manifests').get(recordKey)) as Manifest|undefined;await done;
  const deviceKey=this.deviceKey,lease=this.leaseToken;
  if(!validManifest(value,recordKey,this.deviceId,auth.profile)||!deviceKey||!lease||!this.still(auth))return null;
  const proof=await verifyDownloadManifest(value.token,lease,this.trustedKey,deviceKey,auth.profile,this.deviceId);
  if(!proof||JSON.stringify(proof.selection)!==JSON.stringify(value.spec)||!this.still(auth))return null;
  const recheck=this.transaction('manifests','readonly'),finished=completed(recheck);await this.check(recheck,auth);
  const latest=await request(recheck.objectStore('manifests').get(recordKey)) as Manifest|undefined;
  await this.check(recheck,auth);await finished;
  return validManifest(latest,recordKey,this.deviceId,auth.profile)&&latest.token===value.token&&this.still(auth)&&Date.now()<proof.expiresAt
   ?{token:latest.token,selection:proof.selection,ready:latest.state==='ready'}:null;
 }
 private async readBookGroups(bookId:string,auth:AuthState,inspectExpired=false):Promise<GroupFamily|null>{
  if(!uuid.test(bookId)||!this.still(auth))return null;
  bookId=bookId.toLowerCase();
  const deviceKey=this.deviceKey,lease=this.leaseToken;
  if(!deviceKey||!lease)return null;
  const tx=this.transaction('manifests','readonly'),done=completed(tx);await this.check(tx,auth);
  const prefix=key(this.deviceId,auth.profile).slice(0,-1)+',';
  const range=IDBKeyRange.bound(prefix,prefix+'\uffff',false,true);
  const candidates=await request(tx.objectStore('manifests').getAll(range,MAX_MANIFESTS+1)) as Manifest[];
  await this.check(tx,auth);await done;
  if(candidates.length>MAX_MANIFESTS)return null;
  const groups:SignedGroup[]=[];
  for(const item of candidates){
   if(item?.spec?.group?.bookId!==bookId)continue;
   if(!validManifest(item,this.manifestKey(auth.profile,item.spec.id),this.deviceId,auth.profile))continue;
   const proof=await verifyDownloadManifest(item.token,lease,this.trustedKey,deviceKey,auth.profile,this.deviceId);
   const verified=proof??(inspectExpired?await inspectDownloadManifestForRemoval(item.token,lease,this.trustedKey,deviceKey,auth.profile,this.deviceId):null);
   if(!this.still(auth))return null;
   if(verified&&JSON.stringify(verified.selection)===JSON.stringify(item.spec))groups.push({manifest:item,issuedAt:verified.issuedAt,expiresAt:verified.expiresAt,valid:!!proof});
  }
  const family=selectGroupedBook(groups);if(!family)return null;
  const guard=this.transaction('manifests','readonly'),finished=completed(guard);await this.check(guard,auth);
  const store=guard.objectStore('manifests');
  const latest=await Promise.all(family.groups.map(item=>request(store.get(item.manifest.key)))) as Array<Manifest|undefined>;
  await this.check(guard,auth);await finished;
  if(!this.still(auth)||family.groups.some((item,index)=>latest[index]?.token!==item.manifest.token||latest[index]?.state!==item.manifest.state)||
     family.ready.some(item=>Date.now()>=item.expiresAt))return null;
  return family;
 }
 async getPlayableBook(bookId:string):Promise<OfflineSelection|null>{
  const auth=this.active();if(!auth)return null;
  try{
   const complete=await this.getReady(bookId);
   if(complete?.kind==='book')return complete;
   const groups=await this.readBookGroups(bookId,auth);
   return groups?.ready.length?{id:bookId.toLowerCase(),kind:'book',parts:groups.ready.flatMap(item=>item.manifest.spec.parts)}:null;
  }catch{return null;}
 }
 async begin(token:string,selected:boolean):Promise<void>{
  if(selected!==true)throw Error('Select content before downloading');
  const auth=this.required(),key=this.deviceKey,lease=this.leaseToken;
  if(!key||!lease)throw Error('Offline access is locked');
  await this.revalidateKey(auth);
  const verified=await verifyDownloadManifest(token,lease,this.trustedKey,key,auth.profile,this.deviceId);if(!verified||!this.still(auth))throw Error('Offline manifest unavailable');
  const spec=verified.selection,recordKey=this.manifestKey(auth.profile,spec.id),read=this.transaction('manifests','readonly'),readDone=completed(read);await this.check(read,auth);
  const prior=await request(read.objectStore('manifests').get(recordKey)) as Manifest|undefined;await readDone;
  const priorProof=validManifest(prior,recordKey,this.deviceId,auth.profile)&&prior.token!==token?await verifyDownloadManifest(prior.token,lease,this.trustedKey,key,auth.profile,this.deviceId):null;
  if(!this.still(auth))throw Error('Offline access is locked');
  const tx=this.transaction(['manifests','usage','chunks'],'readwrite'),done=completed(tx),store=tx.objectStore('manifests'),usage=tx.objectStore('usage');
  try{
   await this.check(tx,auth);
   const old=await request(store.get(recordKey)) as Manifest|undefined;
   if(!this.still(auth))throw Error('Offline access is locked');
   if(old){
    if(!validManifest(old,recordKey,this.deviceId,auth.profile)||JSON.stringify(old.spec)!==JSON.stringify(spec))throw Error('Selection already exists or needs maintenance');
    let missingBytes=0;
    // A completed non-grouped book was charged for every signed chunk.
    // A retry can restore a missing chunk without charging its bytes twice.
    // The write transaction keeps demotion and accounting together across tabs.
    if(old.token===token&&old.state==='ready'&&spec.kind==='book'&&!spec.group){
     const expected=spec.parts.reduce((total,part)=>total+part.chunks.length,0);
     const prefix=this.manifestKey(auth.profile,spec.id).slice(0,-1)+',';
     const range=IDBKeyRange.bound(prefix,prefix+'\uffff');
     const found=new Set(await request(tx.objectStore('chunks').getAllKeys(range,expected+1)));
     for(const part of spec.parts){
      for(const [index,chunk] of part.chunks.entries()){
       if(!found.delete(this.chunkKey(auth.profile,spec.id,part.id,index)))missingBytes+=chunk.size;
      }
     }
     if(found.size)throw Error('Offline selection requires maintenance');
     if(!this.still(auth)||Date.now()>=verified.expiresAt)throw Error('Offline manifest unavailable');
    }
    if(old.token!==token||missingBytes>0){
     if(old.token!==token&&(!prior||old.token!==prior.token))throw Error('Selection changed. Try again.');
     if(old.token!==token&&priorProof&&Date.now()<priorProof.expiresAt)throw Error('This download is already authorized. Try renewal after its current manifest expires.');
     const count=await request(store.index('device').count(this.deviceId)),account=await request(usage.get(this.deviceId)) as Usage|undefined;
     if(!account||!Number.isSafeInteger(account.bytes)||account.bytes<missingBytes||!Number.isSafeInteger(missingBytes)||!Number.isSafeInteger(account.manifestCount)||account.manifestCount!==count||!Number.isSafeInteger(account.manifestBytes)||account.manifestBytes<old.manifestBytes||account.manifestBytes>MAX_MANIFEST_BYTES)throw Error('Device storage requires maintenance');
     const manifestBytes=new TextEncoder().encode(JSON.stringify({spec,token})).byteLength,nextBytes=account.manifestBytes-old.manifestBytes+manifestBytes;
     if(!Number.isSafeInteger(nextBytes)||nextBytes<0||nextBytes>MAX_MANIFEST_BYTES)quota();
     store.put({...old,token,manifestBytes,state:'staging'} satisfies Manifest);usage.put({...account,bytes:account.bytes-missingBytes,manifestBytes:nextBytes} satisfies Usage);
    }
   }
   else{
    const count=await request(store.index('device').count(this.deviceId)),account=await request(usage.get(this.deviceId)) as Usage|undefined;
    if((count>0&&!account)||(account&&(!Number.isSafeInteger(account.bytes)||account.bytes<0||!Number.isSafeInteger(account.manifestCount)||account.manifestCount!==count||!Number.isSafeInteger(account.manifestBytes)||account.manifestBytes<0||account.manifestBytes>MAX_MANIFEST_BYTES||(count===0&&account.manifestBytes!==0))))throw Error('Device storage requires maintenance');
    const manifestBytes=new TextEncoder().encode(JSON.stringify({spec,token})).byteLength,used=account?.manifestBytes??0;
    if(count>=MAX_MANIFESTS||used+manifestBytes>MAX_MANIFEST_BYTES)quota();
    if(!this.still(auth))throw Error('Offline access is locked');
    store.add({key:recordKey,device:this.deviceId,profile:auth.profile,spec,token,state:'staging',manifestBytes} satisfies Manifest);
    usage.put({key:this.deviceId,bytes:account?.bytes??0,manifestBytes:used+manifestBytes,manifestCount:count+1} satisfies Usage);
   }
   if(Date.now()>=verified.expiresAt)throw Error('Offline manifest unavailable');await this.check(tx,auth);await done;
  }catch(error){try{tx.abort();}catch{}await done.catch(()=>{});throw error;}
 }
 async writeChunk(selectionId:string,partId:string,index:number,bytes:Uint8Array,signal?:AbortSignal,expectedToken?:string):Promise<void>{
  signal?.throwIfAborted();
  const auth=this.required();if(!uuid.test(selectionId)||!uuid.test(partId)||!Number.isSafeInteger(index)||index<0||!(bytes instanceof Uint8Array)||bytes.byteLength>MAX_CHUNK)throw Error('Invalid offline chunk');
  const immutable=new Uint8Array(bytes);
  await this.revalidateKey(auth);
  const authorized=await this.authorizeManifest(selectionId,auth);if(expectedToken!==undefined&&authorized.manifest.token!==expectedToken)throw Error('Offline selection changed');
  const digest=await hash(immutable);signal?.throwIfAborted();if(!this.still(auth))throw Error('Offline access is locked');
  const estimate=await navigator.storage?.estimate?.().catch(()=>undefined);if(!this.still(auth))throw Error('Offline access is locked');
  signal?.throwIfAborted();const tx=this.transaction(['manifests','chunks','usage'],'readwrite'),done=completed(tx),uncancel=cancelTransaction(tx,signal),manifests=tx.objectStore('manifests'),chunks=tx.objectStore('chunks'),usage=tx.objectStore('usage');
  const manifestKey=this.manifestKey(auth.profile,selectionId),chunkKey=this.chunkKey(auth.profile,selectionId,partId,index),scope=chunkScope([this.deviceId,auth.profile,selectionId.toLowerCase(),partId.toLowerCase(),index]);
  const access=tx.objectStore('access').get(this.deviceId),entry=tx.objectStore('keys').get(key(auth.profile,this.deviceId));
  const manifestRead=manifests.get(manifestKey),previous=chunks.get(chunkKey),accountRead=usage.get(this.deviceId);
  let validationError:unknown;
  accountRead.onsuccess=()=>{
   try{
    const epoch=access.result as {epoch?:number}|undefined,deviceKey=entry.result as {keyVersion?:string;fingerprint?:string}|undefined;
    if(!this.still(auth)||epoch?.epoch!==auth.epoch||deviceKey?.keyVersion!==auth.keyVersion||deviceKey?.fingerprint!==auth.fingerprint)throw Error('Offline access is locked');
    const manifest=manifestRead.result as Manifest|undefined;
    if(!validManifest(manifest,manifestKey,this.deviceId,auth.profile)||manifest.token!==authorized.manifest.token||JSON.stringify(manifest.spec)!==JSON.stringify(authorized.manifest.spec)||Date.now()>=authorized.expiresAt)throw Error('Offline selection requires maintenance');
    const part=manifest.spec.parts.find(item=>item.id===partId.toLowerCase()),expected=part?.chunks[index];
    if(manifest.state!=='staging'||!expected||expected.size!==immutable.byteLength||expected.sha256!==digest)throw Error('Offline chunk failed verification');
    const old=previous.result as StoredChunk|undefined,account=accountRead.result as Usage|undefined,used=account?.bytes??0;
    if(old&&(chunkSize(old.data,scope)!==expected.size))throw Error('Device storage requires maintenance');
    const delta=immutable.byteLength-(old?chunkSize(old.data,scope):0),nextUsed=used+delta;
    if(!Number.isSafeInteger(used)||used<0||!Number.isSafeInteger(nextUsed)||nextUsed<0)throw Error('Device storage requires maintenance');
    if(nextUsed>this.capBytes)quota();
    if(estimate&&typeof estimate.quota==='number'&&typeof estimate.usage==='number'&&delta>0&&estimate.quota-estimate.usage<delta)quota();
    if(!account||!Number.isSafeInteger(account.manifestBytes)||account.manifestBytes<0||account.manifestBytes>MAX_MANIFEST_BYTES||!Number.isSafeInteger(account.manifestCount)||account.manifestCount<1||account.manifestCount>MAX_MANIFESTS)throw Error('Device storage requires maintenance');
    signal?.throwIfAborted();
    // ArrayBuffer structured clone avoids WebKit's IndexedDB Blob staging path.
    chunks.put({key:chunkKey,device:this.deviceId,profile:auth.profile,data:immutable.buffer,revision:crypto.randomUUID()} satisfies StoredChunk);
    usage.put({...account,bytes:nextUsed} satisfies Usage);
   }catch(error){validationError=error;try{tx.abort();}catch{}}
  };
  try{await done;signal?.throwIfAborted();if(!this.still(auth))throw Error('Offline access is locked');}
  catch(error){throw validationError??error;}finally{uncancel();}

 }
 /** Verify a staged chunk before allowing a downloader to skip its range. */
 async hasVerifiedChunk(selectionId:string,partId:string,index:number,signal?:AbortSignal,expectedToken?:string):Promise<boolean>{
  signal?.throwIfAborted();const auth=this.required();if(!uuid.test(selectionId)||!uuid.test(partId)||!Number.isSafeInteger(index)||index<0)throw Error('Invalid offline chunk');
  await this.revalidateKey(auth);const authorized=await this.authorizeManifest(selectionId,auth);if(expectedToken!==undefined&&authorized.manifest.token!==expectedToken)throw Error('Offline selection changed');const part=authorized.manifest.spec.parts.find(value=>value.id===partId.toLowerCase()),expected=part?.chunks[index];if(!expected)throw Error('Invalid offline chunk');
  signal?.throwIfAborted();const scope=chunkScope([this.deviceId,auth.profile,selectionId.toLowerCase(),partId.toLowerCase(),index]),chunkKey=this.chunkKey(auth.profile,selectionId,partId,index),read=this.transaction('chunks','readonly'),readDone=completed(read);await this.check(read,auth);const chunk=await request(read.objectStore('chunks').get(chunkKey)) as StoredChunk|undefined;await readDone;
  signal?.throwIfAborted();if(!this.still(auth)||Date.now()>=authorized.expiresAt)throw Error('Offline access is locked');if(!chunk)return false;if(chunk.key!==chunkKey||chunk.profile!==auth.profile||chunk.device!==this.deviceId||chunkSize(chunk.data,scope)!==expected.size||typeof chunk.revision!=='string')throw Error('Device storage requires maintenance');
  const data=await verifiedBytes(chunk.data,scope,expected,signal);signal?.throwIfAborted();if(!this.still(auth)||Date.now()>=authorized.expiresAt)throw Error('Offline access is locked');
  const tx=this.transaction(['manifests','chunks'],'readonly'),done=completed(tx);await this.check(tx,auth);const current=await request(tx.objectStore('chunks').get(chunkKey)) as StoredChunk|undefined,manifest=await request(tx.objectStore('manifests').get(authorized.manifest.key)) as Manifest|undefined;
  const same=!!current&&current.revision===chunk.revision&&validManifest(manifest,authorized.manifest.key,this.deviceId,auth.profile)&&manifest.token===authorized.manifest.token&&JSON.stringify(manifest.spec)===JSON.stringify(authorized.manifest.spec);await this.check(tx,auth);await done;signal?.throwIfAborted();
  if(!same||!this.still(auth)||Date.now()>=authorized.expiresAt)throw Error('Offline selection changed');return data!==null;
 }
 private async verified(selectionId:string,auth:AuthState,partOnly?:string,retainPart?:string):Promise<{manifest:Manifest;expiresAt:number;revisions:Array<{key:string;revision:string;data?:ChunkBytes}>}|null>{
  if(!uuid.test(selectionId)||!this.still(auth))return null;
  await this.revalidateKey(auth);
  const recordKey=this.manifestKey(auth.profile,selectionId),tx=this.transaction('manifests','readonly'),done=completed(tx);await this.check(tx,auth);const manifest=await request(tx.objectStore('manifests').get(recordKey)) as Manifest|undefined;await done;
  if(!validManifest(manifest,recordKey,this.deviceId,auth.profile)||!this.still(auth))return null;
  const key=this.deviceKey,lease=this.leaseToken;if(!key||!lease)return null;const proof=await verifyDownloadManifest(manifest.token,lease,this.trustedKey,key,auth.profile,this.deviceId);if(!proof||JSON.stringify(proof.selection)!==JSON.stringify(manifest.spec)||!this.still(auth))return null;
  const revisions:Array<{key:string;revision:string;data?:ChunkBytes}>=[];
  const selectedParts=partOnly?manifest.spec.parts.filter(part=>part.id===partOnly):manifest.spec.parts;
  if(!selectedParts.length)return null;
  for(const part of selectedParts)for(const [index,expected] of part.chunks.entries()){
   const chunkKey=this.chunkKey(auth.profile,selectionId,part.id,index),read=this.transaction('chunks','readonly'),finished=completed(read);await this.check(read,auth);const chunk=await request(read.objectStore('chunks').get(chunkKey)) as StoredChunk|undefined;await finished;
   const scope=chunkScope([this.deviceId,auth.profile,selectionId.toLowerCase(),part.id,index]);
   if(!chunk||chunk.key!==chunkKey||chunk.device!==this.deviceId||chunk.profile!==auth.profile||typeof chunk.revision!=='string'||!this.still(auth))return null;
   const data=await verifiedBytes(chunk.data,scope,expected);
   if(!data||!this.still(auth))return null;
   revisions.push({key:chunkKey,revision:chunk.revision,...(part.id===retainPart?{data}:{})});
  }
  if(Date.now()>=proof.expiresAt)return null;return {manifest,expiresAt:proof.expiresAt,revisions};
 }
 async commit(selectionId:string,signal?:AbortSignal,expectedToken?:string):Promise<void>{
  signal?.throwIfAborted();
  const auth=this.required(),verified=await this.verified(selectionId,auth);if(!verified||!this.still(auth)||expectedToken!==undefined&&verified.manifest.token!==expectedToken)throw Error('Download is incomplete or changed');
  signal?.throwIfAborted();const tx=this.transaction(['manifests','chunks'],'readwrite'),done=completed(tx),uncancel=cancelTransaction(tx,signal),manifests=tx.objectStore('manifests'),chunks=tx.objectStore('chunks');
  try{
   await this.check(tx,auth);
   const current=await request(manifests.get(verified.manifest.key)) as Manifest|undefined;
   if(!validManifest(current,verified.manifest.key,this.deviceId,auth.profile)||current.token!==verified.manifest.token||JSON.stringify(current.spec)!==JSON.stringify(verified.manifest.spec))throw Error('Download changed');
   for(const value of verified.revisions){const chunk=await request(chunks.get(value.key)) as StoredChunk|undefined;if(!chunk||chunk.revision!==value.revision)throw Error('Download changed');}
   if(!this.still(auth))throw Error('Offline access is locked');
   if(Date.now()>=verified.expiresAt)throw Error('Offline manifest unavailable');signal?.throwIfAborted();manifests.put({...current,state:'ready'} satisfies Manifest);await this.check(tx,auth);await done;signal?.throwIfAborted();
  }catch(error){try{tx.abort();}catch{}await done.catch(()=>{});throw error;}finally{uncancel();}
 }
 async getReady(selectionId:string):Promise<OfflineSelection|null>{
  try{
   const auth=this.active();if(!auth)return null;const value=await this.verified(selectionId,auth);
   if(!value){
    const groups=await this.readBookGroups(selectionId,auth);
    return groups&&groups.ready.length===groups.total?{id:selectionId.toLowerCase(),kind:'book',parts:groups.ready.flatMap(item=>item.manifest.spec.parts)}:null;
   }
   if(value.manifest.spec.group||value.manifest.state!=='ready'||!this.still(auth))return null;
   const tx=this.transaction(['manifests','chunks'],'readonly'),done=completed(tx),manifests=tx.objectStore('manifests'),chunks=tx.objectStore('chunks');
   await this.check(tx,auth);
   const current=await request(manifests.get(value.manifest.key)) as Manifest|undefined;
   let matches=validManifest(current,value.manifest.key,this.deviceId,auth.profile)&&current.state==='ready'&&current.token===value.manifest.token&&JSON.stringify(current.spec)===JSON.stringify(value.manifest.spec);
   for(const expected of value.revisions){const found=await request(chunks.get(expected.key)) as StoredChunk|undefined;if(!found||found.revision!==expected.revision)matches=false;}
   await this.check(tx,auth);await done;return matches&&this.still(auth)&&Date.now()<value.expiresAt?value.manifest.spec:null;
  }catch{return null;}
 }
 /** Bound and verify this profile's stored manifests. A ready marker is not a
  * playback guarantee: readPartForPlayback rehashes the actual bytes again. */
 async listVerifiedSelections(expectedProfile:string,signal?:AbortSignal):Promise<{items:OfflineSelectionSummary[];unavailable:number;usedBytes:number;limitBytes:number}>{
  signal?.throwIfAborted();const auth=this.required();if(!uuid.test(expectedProfile)||auth.profile!==expectedProfile.toLowerCase())throw Error('Offline access is locked');await this.revalidateKey(auth);
  const tx=this.transaction(['manifests','usage'],'readonly'),done=completed(tx);await this.check(tx,auth);const store=tx.objectStore('manifests'),account=await request(tx.objectStore('usage').get(this.deviceId)) as Usage|undefined;
  let metadataBytes=0;const all=await new Promise<Manifest[]>((resolve,reject)=>{const values:Manifest[]=[],cursor=store.index('device').openCursor(IDBKeyRange.only(this.deviceId));cursor.onerror=()=>reject(cursor.error);cursor.onsuccess=()=>{try{const row=cursor.result;if(!row){resolve(values);return;}const item=row.value as Manifest;if(values.length>=MAX_MANIFESTS||!item||typeof item.profile!=='string'||!uuid.test(item.profile)||item.profile!==item.profile.toLowerCase()||!validManifest(item,item.key,this.deviceId,item.profile)||item.key!==this.manifestKey(item.profile,item.spec.id))throw Error('Device storage requires maintenance');metadataBytes+=item.manifestBytes;if(metadataBytes>MAX_MANIFEST_BYTES)throw Error('Device storage requires maintenance');values.push(item);row.continue();}catch(error){try{tx.abort();}catch{}reject(error);}};});await this.check(tx,auth);await done;signal?.throwIfAborted();
  if(all.length>MAX_MANIFESTS||(all.length>0&&!account)||(account&&(!Number.isSafeInteger(account.bytes)||account.bytes<0||!Number.isSafeInteger(account.manifestBytes)||account.manifestBytes<0||account.manifestBytes>MAX_MANIFEST_BYTES||account.manifestCount!==all.length)))throw Error('Device storage requires maintenance');
  const mine=all.filter(item=>item.profile===auth.profile);
  if(metadataBytes!==(account?.manifestBytes??0))throw Error('Device storage requires maintenance');const key=this.deviceKey,lease=this.leaseToken;if(!key||!lease)throw Error('Offline access is locked');
  const items:OfflineSelectionSummary[]=[];let unavailable=0,validUntil=Number.MAX_SAFE_INTEGER;
  const members=new Map<string,SignedGroup[]>();
  for(const item of mine){
   signal?.throwIfAborted();const proof=await verifyDownloadManifest(item.token,lease,this.trustedKey,key,auth.profile,this.deviceId),inspection=proof??await inspectDownloadManifestForRemoval(item.token,lease,this.trustedKey,key,auth.profile,this.deviceId);
   if(!this.still(auth))throw Error('Offline access is locked');
   if(!inspection||JSON.stringify(inspection.selection)!==JSON.stringify(item.spec)){unavailable++;continue;}
   if(proof)validUntil=Math.min(validUntil,proof.expiresAt);
   if(item.spec.group){
    const id=item.spec.group.bookId,list=members.get(id)??[];
    list.push({manifest:item,issuedAt:inspection.issuedAt,expiresAt:inspection.expiresAt,valid:!!proof});members.set(id,list);continue;
   }
   const bytes=item.spec.parts.reduce((total,part)=>total+part.chunks.reduce((sum,chunk)=>sum+chunk.size,0),0);
   if(!Number.isSafeInteger(bytes))throw Error('Offline selection too large');
   const revision=await hash(new TextEncoder().encode(item.token));items.push({id:item.spec.id,kind:item.spec.kind,state:proof?item.state:'expired',bytes,revision});
  }
  for(const [id,groups] of members){
   if(items.some(item=>item.id===id))continue;
   const family=selectGroupedBook(groups);if(!family){unavailable++;continue;}
   const bytes=family.groups.reduce((total,item)=>total+item.manifest.spec.parts.reduce((subtotal,part)=>subtotal+part.chunks.reduce((sum,chunk)=>sum+chunk.size,0),0),0);
   if(!Number.isSafeInteger(bytes))throw Error('Offline selection too large');
   items.push({id,kind:'book',state:family.ready.length===family.total?'ready':family.groups.some(item=>item.valid)?'staging':'expired',bytes,revision:await groupRevision(family),groupProgress:{ready:family.ready.length,total:family.total}});
  }
  const current=this.transaction(['manifests','usage'],'readonly'),finished=completed(current);await this.check(current,auth);const currentAccount=await request(current.objectStore('usage').get(this.deviceId)) as Usage|undefined,currentCount=await request(current.objectStore('manifests').index('device').count(this.deviceId));if(currentCount!==all.length)throw Error('Offline selections changed');
  for(const original of all){const value=await request(current.objectStore('manifests').get(original.key)) as Manifest|undefined;if(!validManifest(value,original.key,this.deviceId,original.profile)||value.token!==original.token||value.state!==original.state||value.manifestBytes!==original.manifestBytes||JSON.stringify(value.spec)!==JSON.stringify(original.spec))throw Error('Offline selections changed');}
  if((currentAccount?.bytes??0)!==(account?.bytes??0)||(currentAccount?.manifestBytes??0)!==(account?.manifestBytes??0)||(currentAccount?.manifestCount??0)!==(account?.manifestCount??0))throw Error('Offline selections changed');await this.check(current,auth);await finished;signal?.throwIfAborted();if(!this.still(auth)||Date.now()>=validUntil)throw Error('Offline access is locked');return {items,unavailable,usedBytes:account?.bytes??0,limitBytes:this.capBytes};
 }
 async readPartForPlayback(selectionId:string,partId:string,expectedProfile?:string):Promise<{blob:Blob;kind:'track'|'book';selectionId:string;partId:string;expiresAt:number}|null>{
  try{
   const auth=this.active();if(!auth||!uuid.test(selectionId)||!uuid.test(partId)||expectedProfile!==undefined&&(!uuid.test(expectedProfile)||auth.profile!==expectedProfile.toLowerCase()))return null;
   selectionId=selectionId.toLowerCase();partId=partId.toLowerCase();
   const local=await this.resumeManifest(selectionId,auth.profile);
   const grouped=local?.ready&&!local.selection.group?null:await this.readBookGroups(selectionId,auth);
   const member=grouped?.ready.find(item=>item.manifest.spec.parts.some(part=>part.id===partId));
   const storageId=member?.manifest.spec.id??selectionId;
   const verified=await this.verified(storageId,auth,member?partId:undefined,partId);
   if(!verified||verified.manifest.state!=='ready'||(member?verified.manifest.token!==member.manifest.token:!!verified.manifest.spec.group))return null;
   const part=verified.manifest.spec.parts.find(value=>value.id===partId);if(!part)return null;
   const tx=this.transaction(['manifests','chunks'],'readonly'),done=completed(tx),manifests=tx.objectStore('manifests'),store=tx.objectStore('chunks');
   await this.check(tx,auth);
   const current=await request(manifests.get(verified.manifest.key)) as Manifest|undefined;
   let matches=validManifest(current,verified.manifest.key,this.deviceId,auth.profile)&&current.state==='ready'&&current.token===verified.manifest.token&&JSON.stringify(current.spec)===JSON.stringify(verified.manifest.spec);
   const selected=new Set(part.chunks.map((_,index)=>this.chunkKey(auth.profile,storageId,part.id,index))),chunks:ChunkBytes[]=[];
   for(const expected of verified.revisions){const value=await request(store.get(expected.key)) as StoredChunk|undefined;if(!value||value.revision!==expected.revision)matches=false;else if(selected.has(expected.key)){if(expected.data)chunks.push(expected.data);else matches=false;}}
   await this.check(tx,auth);await done;return matches&&this.still(auth)&&Date.now()<verified.expiresAt?{blob:new Blob(chunks),kind:verified.manifest.spec.kind,selectionId,partId:part.id,expiresAt:verified.expiresAt}:null;
  }catch{return null;}
 }
 async readPart(selectionId:string,partId:string):Promise<Blob|null>{return (await this.readPartForPlayback(selectionId,partId))?.blob??null;}
 /** Remove only the exact signed manifest shown by a current profile-scoped
  * listing. Expired signatures may authorize removal, never playback. */
 async removeVerifiedSelection(selectionId:string,revision:string):Promise<void>{
  const auth=this.required();if(!uuid.test(selectionId)||!/^[a-f0-9]{64}$/.test(revision))throw Error('Invalid selection');await this.revalidateKey(auth);
  const key=this.manifestKey(auth.profile,selectionId),tx=this.transaction('manifests','readonly'),done=completed(tx);await this.check(tx,auth);const manifest=await request(tx.objectStore('manifests').get(key)) as Manifest|undefined;await done;
  if(!manifest){
   const family=await this.readBookGroups(selectionId,auth,true);
   if(!family||await groupRevision(family)!==revision||!this.still(auth))throw Error('Offline selection changed');
   return this.removeSelections(family.observed.map(item=>({id:item.manifest.spec.id,expectedToken:item.manifest.token})),selectionId);
  }
  const deviceKey=this.deviceKey,lease=this.leaseToken;if(!validManifest(manifest,key,this.deviceId,auth.profile)||!deviceKey||!lease)throw Error('Offline selection requires maintenance');
  const proof=await inspectDownloadManifestForRemoval(manifest.token,lease,this.trustedKey,deviceKey,auth.profile,this.deviceId);if(!proof||JSON.stringify(proof.selection)!==JSON.stringify(manifest.spec)||await hash(new TextEncoder().encode(manifest.token))!==revision||!this.still(auth))throw Error('Offline selection changed');
  return this.remove(selectionId,manifest.token);
 }
 async remove(selectionId:string,expectedToken?:string):Promise<void>{
  return this.removeSelections([{id:selectionId,expectedToken}]);
 }
 private async removeSelections(selections:Array<{id:string;expectedToken?:string}>,groupedBookId?:string):Promise<void>{
  const auth=this.required();if(!selections.length||selections.some(selection=>!uuid.test(selection.id)))throw Error('Invalid selection');
  await this.revalidateKey(auth);
  const tx=this.transaction(['manifests','chunks','usage'],'readwrite'),done=completed(tx),manifests=tx.objectStore('manifests'),chunks=tx.objectStore('chunks'),usage=tx.objectStore('usage');
  try{
   await this.check(tx,auth);
   if(groupedBookId){
    const observed=new Map(selections.map(item=>[item.id,item.expectedToken]));
    const prefix=key(this.deviceId,auth.profile).slice(0,-1)+',';
    const range=IDBKeyRange.bound(prefix,prefix+'\uffff',false,true);
    const current=await request(manifests.getAll(range,MAX_MANIFESTS+1)) as Manifest[];
    const members=current.filter(item=>item?.spec?.group?.bookId===groupedBookId);
    if(current.length>MAX_MANIFESTS||members.length!==selections.length||members.some(item=>observed.get(item.spec.id)!==item.token))throw Error('Offline selection changed');
   }
   const account=await request(usage.get(this.deviceId)) as Usage|undefined,count=await request(manifests.index('device').count(this.deviceId));
   let removed=0,removedMeta=0,removedCount=0;
   for(const {id,expectedToken} of selections){
    const recordKey=this.manifestKey(auth.profile,id),manifest=await request(manifests.get(recordKey)) as Manifest|undefined;
    if(!manifest){if(groupedBookId)throw Error('Offline selection changed');continue;}
    if(!validManifest(manifest,recordKey,this.deviceId,auth.profile)||expectedToken!==undefined&&manifest.token!==expectedToken)
     throw Error('Offline selection requires maintenance');
    if(!account||!Number.isSafeInteger(account.bytes)||account.bytes<0||!Number.isSafeInteger(account.manifestBytes)||account.manifestBytes<manifest.manifestBytes||account.manifestBytes>MAX_MANIFEST_BYTES||!Number.isSafeInteger(account.manifestCount)||account.manifestCount!==count||count<1)throw Error('Device storage requires maintenance');
    for(const part of manifest.spec.parts)for(const [index,expected] of part.chunks.entries()){
     const chunkKey=this.chunkKey(auth.profile,id,part.id,index),chunk=await request(chunks.get(chunkKey)) as StoredChunk|undefined;
     if(chunk){
      const scope=chunkScope([this.deviceId,auth.profile,id.toLowerCase(),part.id,index]);
      const size=chunkSize(chunk.data,scope);
      if(size!==expected.size)throw Error('Device storage requires maintenance');
      removed+=size;
      if(!Number.isSafeInteger(removed)||removed>account.bytes)throw Error('Device storage requires maintenance');
      chunks.delete(chunkKey);
     }
    }
    manifests.delete(recordKey);removedMeta+=manifest.manifestBytes;removedCount++;
   }
   if(!this.still(auth))throw Error('Offline access is locked');
   if(removedCount){
    if(!account||!Number.isSafeInteger(account.bytes-removed)||account.bytes-removed<0||removedMeta>account.manifestBytes||removedCount>account.manifestCount)
     throw Error('Device storage requires maintenance');
    usage.put({...account,bytes:account.bytes-removed,manifestBytes:account.manifestBytes-removedMeta,manifestCount:account.manifestCount-removedCount} satisfies Usage);
   }
   await this.check(tx,auth);await done;
  }catch(error){try{tx.abort();}catch{}await done.catch(()=>{});throw error;}
 }
}
