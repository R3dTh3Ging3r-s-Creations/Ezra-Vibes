import {verifyDownloadManifest} from './download-manifest';
import type {BrowserDeviceKey} from './device-key';
import type {DeviceStore,OfflineSelection} from './device-store';
import type {OfflineBookTransferGroup} from './book-device-session';

async function boundedBody(response:Response,limit:number,signal:AbortSignal,exact?:number):Promise<Uint8Array>{
 if(!response.body)throw Error('Offline response unavailable');const reader=response.body.getReader(),bytes=new Uint8Array(limit);let size=0,complete=false;
 try{for(;;){signal.throwIfAborted();const result=await reader.read();signal.throwIfAborted();if(result.done)break;if(!(result.value instanceof Uint8Array)||size+result.value.byteLength>limit)throw Error('Offline response exceeded its bound');bytes.set(result.value,size);size+=result.value.byteLength;}if(exact!==undefined&&size!==exact)throw Error('Offline response incomplete');complete=true;return bytes.slice(0,size);}
 finally{if(!complete)void reader.cancel().catch(()=>{});reader.releaseLock();}
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxToken=65536;
type RequestedGroup=OfflineBookTransferGroup&{index:number;total:number;revision?:string};
function matchesGroup(selection:OfflineSelection,bookId:string,requested:RequestedGroup):boolean{
 const group=selection.group;
 return selection.kind==='book'&&selection.id===requested.id&&group?.bookId===bookId&&group.index===requested.index&&group.total===requested.total&&
  (requested.revision===undefined||group.revision===requested.revision)&&selection.parts.length===requested.chapters&&
  selection.parts.reduce((sum,part)=>sum+part.chunks.reduce((bytes,chunk)=>bytes+chunk.size,0),0)===requested.bytes;
}
function bookPath(bookId:string,groupId?:string){
 const parent=`/api/offline/books/${encodeURIComponent(bookId)}`;
 return groupId?parent+`/groups/${encodeURIComponent(groupId)}`:parent;
}
type DeviceIdentity={store:DeviceStore;leaseToken:string;signer:CryptoKey;deviceKey:BrowserDeviceKey;profileId:string;deviceId:string;selected:boolean;signal:AbortSignal};
type DownloadRequest=DeviceIdentity&{manifestToken:string;onProgress?:(bytes:number,total:number)=>void};
// WebKit can send Origin: null for no-referrer on these same-origin POSTs.
// Preserve the Origin required by the server without sending off-site referrers.
const post=(signal:AbortSignal)=>({method:'POST',mode:'same-origin' as const,credentials:'same-origin' as const,cache:'no-store' as const,redirect:'error' as const,referrerPolicy:'same-origin' as const,signal});
const headers=(profileId:string)=>({'Content-Type':'application/json','X-Expected-Profile-Id':profileId.toLowerCase()});
function selectedBookId(value:string):string{if(!uuid.test(value))throw Error('Invalid book');return value.toLowerCase();}
async function responseObject(response:Response,limit:number,signal:AbortSignal,keys:string):Promise<Record<string,unknown>>{
 if(response.status!==200||response.redirected){void response.body?.cancel().catch(()=>{});throw Error('Offline response unavailable');}
 const bytes=await boundedBody(response,limit,signal);
 const value:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==keys)throw Error('Offline response unavailable');
 return value as Record<string,unknown>;
}
// Start a new handshake after the shared admission window, not a replay of
// a proof that may have expired or been replaced while waiting.
function throttleDelay(response:Response):number|null{
 if(response.status!==429||response.redirected)return null;
 const header=response.headers.get('Retry-After');
 if(!header||!/^(?:[1-9]|[1-5][0-9]|60)$/.test(header))return null;
 void response.body?.cancel().catch(()=>{});
 return Number(header)*1000;
}
async function waitForAdmission(ms:number,signal:AbortSignal):Promise<void>{
 signal.throwIfAborted();
 await new Promise<void>((resolve,reject)=>{
  const abort=()=>{clearTimeout(timer);reject(signal.reason);};
  const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);
  signal.addEventListener('abort',abort,{once:true});
 });
 signal.throwIfAborted();
}
/** The explicit selection is the only permission to initiate a download.
 * Keep the original token for partial retries; a new token is not a resume. */
export async function requestOfflineBookManifest(options:DeviceIdentity&{bookId:string;group?:RequestedGroup}):Promise<string>{
 const {store,profileId,deviceId,deviceKey,leaseToken,signer,selected}=options;
 if(selected!==true||!(options.signal instanceof AbortSignal)||!deviceKey.isBound(profileId,deviceId))throw Error('Select content before downloading');
 const bookId=selectedBookId(options.bookId),operation=AbortSignal.any([options.signal,store.accessSignal(profileId)]),device=deviceId.toLowerCase();
 const group=options.group,selectionId=group?selectedBookId(group.id):bookId;
 const path=bookPath(bookId,group?.id)+'/manifest';
 for(let retry=0;;retry++){
  operation.throwIfAborted();
  const signal=AbortSignal.any([operation,AbortSignal.timeout(60000)]);
  const requested=await fetch(`${path}/challenge`,{...post(signal),headers:headers(profileId),body:JSON.stringify({deviceId:device})});
  const challengeDelay=group?throttleDelay(requested):null;
  if(challengeDelay!==null&&retry<2){await waitForAdmission(challengeDelay,operation);continue;}
  const challenge=await responseObject(requested,2048,signal,'deviceId,message');
  if(challenge.deviceId!==device||typeof challenge.message!=='string')throw Error('Offline challenge unavailable');
  const signature=await deviceKey.proveManifestChallenge(challenge.message,profileId,deviceId,selectionId);signal.throwIfAborted();
  const response=await fetch(`${path}/issue`,{...post(signal),headers:headers(profileId),body:JSON.stringify({deviceId:device,lease:leaseToken,signature})});
  const issueDelay=group?throttleDelay(response):null;
  if(issueDelay!==null&&retry<2){await waitForAdmission(issueDelay,operation);continue;}
  const issued=await responseObject(response,maxToken+64,signal,'manifest');
  if(typeof issued.manifest!=='string'||issued.manifest.length>maxToken)throw Error('Offline manifest unavailable');
  const verified=await verifyDownloadManifest(issued.manifest,leaseToken,signer,deviceKey,profileId,deviceId);signal.throwIfAborted();
  if(!verified||(group?!matchesGroup(verified.selection,bookId,group):
   verified.selection.kind!=='book'||verified.selection.id!==bookId||verified.selection.group!==undefined))throw Error('Offline manifest unavailable');
  return issued.manifest;
 }
}
/** Isolated transport only; configured application routes remain unwired. */
export async function downloadOfflineTrack(options:DownloadRequest):Promise<void>{return downloadSelection(options);}
export async function downloadOfflineBook(options:DownloadRequest&{bookId:string}):Promise<void>{return downloadSelection(options,selectedBookId(options.bookId));}
export async function downloadOfflineBookGroups(options:DeviceIdentity&{bookId:string;groups:OfflineBookTransferGroup[];onProgress?:(bytes:number,total:number,readyGroups:number,totalGroups:number)=>void}):Promise<void>{
 const bookId=selectedBookId(options.bookId),ids=new Set<string>(),partsSeen=new Set<string>();
 const groups=options.groups.map(group=>({...group,id:selectedBookId(group.id)}));
 if(!groups.length||groups.length>256)throw Error('Invalid offline book groups');
 for(const group of groups){
  if(group.id===bookId||ids.has(group.id))throw Error('Invalid offline book groups');
  ids.add(group.id);
 }
 let revision:string|undefined,completed=0,readyGroups=0;
 const total=groups.reduce((sum,group)=>sum+group.bytes,0);
 if(total<1||!Number.isSafeInteger(total))throw Error('Invalid offline book groups');
 for(const [index,group] of groups.entries()){
  options.signal.throwIfAborted();
  const candidate:RequestedGroup={...group,index,total:groups.length,revision};
  const stored=await options.store.resumeManifest(group.id,options.profileId);
  if(stored&&!matchesGroup(stored.selection,bookId,candidate))throw Error('Offline book group changed');
  const manifestToken=stored?.token??await requestOfflineBookManifest({...options,bookId,group:candidate});
  const proof=await verifyDownloadManifest(manifestToken,options.leaseToken,options.signer,options.deviceKey,options.profileId,options.deviceId);
  if(!proof||!matchesGroup(proof.selection,bookId,candidate))throw Error('Offline book group changed');
  for(const part of proof.selection.parts){
   if(partsSeen.has(part.id))throw Error('Duplicate grouped audiobook chapter');
   partsSeen.add(part.id);
  }
  revision=proof.selection.group!.revision;
  if(!stored?.ready)await downloadSelection({...options,manifestToken,onProgress:(bytes)=>options.onProgress?.(completed+bytes,total,readyGroups,groups.length)},bookId,candidate);
  options.signal.throwIfAborted();completed+=group.bytes;readyGroups++;
  options.onProgress?.(completed,total,readyGroups,groups.length);
 }
}
async function downloadSelection(options:DownloadRequest,bookId?:string,group?:RequestedGroup):Promise<void>{
 const {signal,store,manifestToken,leaseToken,signer,deviceKey,profileId,deviceId,selected}=options;if(selected!==true||!(signal instanceof AbortSignal))throw Error('Select content before downloading');signal.throwIfAborted();
 if(typeof manifestToken!=='string'||manifestToken.length>maxToken)throw Error('Offline manifest unavailable');
 const manifest=await verifyDownloadManifest(manifestToken,leaseToken,signer,deviceKey,profileId,deviceId);signal.throwIfAborted();
 if(!manifest)throw Error('Offline manifest unavailable');
 const selection=manifest.selection.id;
 if(bookId?(group?!matchesGroup(manifest.selection,bookId,group):manifest.selection.kind!=='book'||selection!==bookId||manifest.selection.group!==undefined):manifest.selection.kind!=='track'||manifest.selection.parts.length!==1||manifest.selection.parts[0]!.id!==selection)throw Error('Offline manifest unavailable');
 // Snapshot verified descriptors before awaits. Only signed part IDs enter
 // the fixed same-origin paths, never arbitrary paths from the caller.
 const parts=manifest.selection.parts.map(part=>{
  if(part.chunks.length>(group?512:128))throw Error('Offline manifest unavailable');
  const chunks=part.chunks.map(chunk=>({...chunk})),total=chunks.reduce((bytes,chunk)=>bytes+chunk.size,0);
  if(!Number.isSafeInteger(total))throw Error('Offline selection too large');
  return {id:part.id,chunks,total};
 });
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(manifestToken)),manifestHash=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');signal.throwIfAborted();
 await store.begin(manifestToken,true);signal.throwIfAborted();const operationSignal=AbortSignal.any([signal,store.accessSignal(profileId)]);
 const totalBytes=parts.reduce((sum,part)=>sum+part.total,0);let completedBytes=0;
 const advance=(size:number)=>{completedBytes+=size;options.onProgress?.(completedBytes,totalBytes);};
 for(const part of parts){
  let offset=0;
  for(const [index,chunk] of part.chunks.entries()){
   operationSignal.throwIfAborted();const start=offset,end=offset+chunk.size-1;offset+=chunk.size;
   if(await store.hasVerifiedChunk(selection,part.id,index,operationSignal,manifestToken)){advance(chunk.size);continue;}
   const path=bookId?`${bookPath(bookId,group?.id)}/parts/${encodeURIComponent(part.id)}/chunks/${index}`:`/api/offline/tracks/${encodeURIComponent(part.id)}/chunks/${index}`;
   const requestChunk=async():Promise<Uint8Array>=>{
    for(let retry=0;;retry++){
     operationSignal.throwIfAborted();
     const remaining=manifest.expiresAt-Date.now();if(remaining<=0)throw Error('Offline manifest unavailable');
     const requestSignal=AbortSignal.any([operationSignal,AbortSignal.timeout(Math.min(60000,remaining))]),common=post(requestSignal);
     const wait=async(ms:number)=>{
      if(retry>=2||Date.now()+ms>=manifest.expiresAt)throw Error('Offline range temporarily limited');
      await waitForAdmission(ms,operationSignal);
     };
     const started=await fetch(`${path}/challenge`,{...common,headers:headers(profileId),body:JSON.stringify({deviceId:deviceId.toLowerCase(),manifestHash})});
     const challengeDelay=throttleDelay(started);if(challengeDelay!==null){await wait(challengeDelay);continue;}
     const challenge=await responseObject(started,2048,requestSignal,'deviceId,message');
     if(challenge.deviceId!==deviceId.toLowerCase()||typeof challenge.message!=='string')throw Error('Offline challenge unavailable');
     const signature=await deviceKey.proveRangeChallenge(challenge.message,profileId,deviceId,part.id,manifestHash,index,Date.now(),group?511:127);requestSignal.throwIfAborted();
     const response=await fetch(path,{...common,headers:{...headers(profileId),Range:`bytes=${start}-${end}`},body:JSON.stringify({deviceId:deviceId.toLowerCase(),manifest:manifestToken,lease:leaseToken,signature})});
     const rangeDelay=throttleDelay(response);if(rangeDelay!==null){await wait(rangeDelay);continue;}
     if(response.status!==206||response.redirected||response.headers.get('Content-Range')!==`bytes ${start}-${end}/${part.total}`||response.headers.get('Content-Length')!==String(chunk.size)||!['','identity'].includes((response.headers.get('Content-Encoding')??'').toLowerCase())||!response.body){void response.body?.cancel().catch(()=>{});throw Error('Offline range unavailable');}
     return boundedBody(response,chunk.size,requestSignal,chunk.size);
    }
   };
   const bytes=await requestChunk();
   operationSignal.throwIfAborted();await store.writeChunk(selection,part.id,index,bytes,operationSignal,manifestToken);advance(chunk.size);
  }
 }
 operationSignal.throwIfAborted();await store.commit(selection,operationSignal,manifestToken);
}
