import {createHash} from 'node:crypto';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource,type MediaSourceRepository,type SecureSourceOpener} from '../media/media-delivery.js';
import {verifiedSnapshotIdentity,type VerifiedSnapshotPool} from '../media/verified-snapshot.js';
import {OfflineDevices} from './devices.js';
import type {EmbeddedBookPreparation} from './embedded-book-preparation.js';
import type {OfflineBookPartMapping} from './book-part-mapping.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type RangeRequest={owner:string;deviceId:string;index:number;manifest:string;lease:string;signature:Buffer;range:string;reauthorize:()=>Promise<void>;signal?:AbortSignal};
type RangeResult={start:number;end:number;total:number;bytes:Buffer};

/** Unregistered candidate. Current Members and device revocation checks cannot
 * be made atomic with external grants or bytes already sent to the client. */
export class OfflineRangeService {
 private active=0;private readonly roots:Map<string,LibraryRoot>;
 constructor(private readonly options:{devices:OfflineDevices;repository:MediaSourceRepository;roots:readonly LibraryRoot[];snapshots:VerifiedSnapshotPool;openSource?:SecureSourceOpener;maxConcurrent?:number;bookParts?:OfflineBookPartMapping;prepared?:EmbeddedBookPreparation}){
  if(!Number.isSafeInteger(options.maxConcurrent??2)||(options.maxConcurrent??2)<1||(options.maxConcurrent??2)>4)throw Error('Invalid offline range limit');
  this.roots=new Map(options.roots.filter(root=>root.purpose==='library'&&(root.kind==='track'||options.bookParts&&root.kind==='audiobook')).map(root=>[root.id,{...root}]));
 }
 async read(input:RangeRequest&{trackId:string}):Promise<RangeResult>{
  return this.readVerified(input,{kind:'track',trackId:input.trackId});
 }
 async bookPartAvailable(bookId:string,partId:string):Promise<boolean>{
  if(!this.options.bookParts||!uuid.test(bookId)||!uuid.test(partId))return false;
  const id=bookId.toLowerCase(),part=partId.toLowerCase();
  if(await this.options.bookParts.resolveWholeFilePart(id,part))return true;
  return (await this.options.prepared?.ready(id))?.parts.some(item=>item.id===part)??false;
 }
 async readBookPart(input:RangeRequest&{bookId:string;partId:string;groupId?:string}):Promise<RangeResult>{
  if(!this.options.bookParts||!uuid.test(input.bookId)||!uuid.test(input.partId))throw Error('Offline range unavailable');
  return this.readVerified(input,{kind:'audiobook',bookId:input.bookId.toLowerCase(),partId:input.partId.toLowerCase(),groupId:input.groupId});
 }
 private async readVerified(input:RangeRequest,selected:{kind:'track';trackId:string}|{kind:'audiobook';bookId:string;partId:string;groupId?:string}):Promise<RangeResult>{
  if(this.active>=(this.options.maxConcurrent??2)||!Number.isSafeInteger(input.index)||input.index<0||input.index>=(selected.kind==='audiobook'&&selected.groupId?512:128)||!Buffer.isBuffer(input.signature)||input.signature.length!==64||typeof input.range!=='string'||input.range.length>64||typeof input.reauthorize!=='function'||input.signal?.aborted)throw Error('Offline range unavailable');
  this.active++;const {owner,deviceId,index,manifest,lease,range,reauthorize,signal}=input,signature=Buffer.from(input.signature);
  try{
   const resolveMediaId=async()=>selected.kind==='track'?selected.trackId.toLowerCase():await this.options.bookParts!.resolveWholeFilePart(selected.bookId,selected.partId);
   const auth=selected.kind==='track'
    ? await this.options.devices.consumeRangeProof(owner,deviceId,selected.trackId,index,signature,lease,manifest)
    : await this.options.devices.consumeBookPartRangeProof(owner,deviceId,selected.bookId,selected.partId,index,signature,lease,manifest,selected.groupId);
   const chunks='parts' in auth.selection?auth.selection.parts[0].chunks:auth.selection.chunks;
   signal?.throwIfAborted();const chunk=chunks[index];if(!chunk)throw Error('Offline range unavailable');
   let total=0,start=0;for(const [i,value] of chunks.entries()){if(i<index)start+=value.size;total+=value.size;}const end=start+chunk.size-1;if(!Number.isSafeInteger(total)||range!==`bytes=${start}-${end}`)throw Error('Offline range unavailable');
   if(selected.kind==='audiobook'&&this.options.prepared){
    const ready=this.options.prepared;
    const revision=await ready.bound(selected.bookId,manifest);
    if(revision){
     const result=await ready.range(selected.bookId,selected.partId,chunk,start,total,signal);
     if(result.revision!==revision)throw Error('Offline chapter changed');
     await reauthorize();signal?.throwIfAborted();
     if((await ready.ready(selected.bookId))?.revision!==revision)throw Error('Offline chapter changed');
     await this.options.devices.recheckRangeDevice(owner,deviceId,auth.fingerprint,lease,auth.expiresAt);
     signal?.throwIfAborted();return {start,end,total,bytes:result.bytes};
    }
   }
   if(selected.kind==='audiobook'&&selected.groupId)throw Error('Offline group unavailable');
   const mediaId=await resolveMediaId();if(!mediaId||!uuid.test(mediaId))throw Error('Offline range unavailable');
   const sources=await this.options.repository.resolve(mediaId);
   for(const source of sources.slice(0,32)){
    signal?.throwIfAborted();const root=this.roots.get(source.rootId);if(!root||root.kind!==selected.kind||source.id.toLowerCase()!==mediaId||source.kind!==selected.kind||source.availability!=='ready'||!source.contentHash||!/^[a-f0-9]{64}$/.test(source.contentHash))continue;
    let original:Awaited<ReturnType<SecureSourceOpener>>|undefined,snapshot:Awaited<ReturnType<VerifiedSnapshotPool['prepare']>>|undefined;
    try{
     original=await (this.options.openSource??openSecureLibrarySource)(root,source.relativePath);if(original.size!==total)throw Error('Offline range unavailable');
     snapshot=await this.options.snapshots.prepare(original.handle,source.contentHash,signal);await original.validate?.();await original.handle.close();original=undefined;
     const identity=verifiedSnapshotIdentity(snapshot);if(!identity||identity.hash!==source.contentHash||identity.size!==total||snapshot.size!==total)throw Error('Offline range unavailable');
     const bytes=Buffer.alloc(chunk.size);let read=0;while(read<bytes.length){signal?.throwIfAborted();const result=await snapshot.handle.read(bytes,read,bytes.length-read,start+read);if(!result.bytesRead)throw Error('Offline range unavailable');read+=result.bytesRead;}
     if(createHash('sha256').update(bytes).digest('hex')!==chunk.sha256)throw Error('Offline range unavailable');signal?.throwIfAborted();await reauthorize();signal?.throwIfAborted();if(selected.kind==='audiobook'&&await resolveMediaId()!==mediaId)throw Error('Offline range unavailable');await this.options.devices.recheckRangeDevice(owner,deviceId,auth.fingerprint,lease,auth.expiresAt);signal?.throwIfAborted();
     return {start,end,total,bytes};
    }catch(error){if(signal?.aborted)throw error;if(snapshot)throw error;}
    finally{await original?.handle.close().catch(()=>{});if(snapshot)await snapshot.release();}
   }
   throw Error('Offline range unavailable');
  }finally{this.active--;}
 }
}
