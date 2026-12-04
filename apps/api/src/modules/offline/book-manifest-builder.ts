import {createHash} from 'node:crypto';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource,type MediaSourceRepository,type SecureSourceOpener} from '../media/media-delivery.js';
import {verifiedSnapshotIdentity,type VerifiedSnapshot,type VerifiedSnapshotPool} from '../media/verified-snapshot.js';
import {maxOfflineBookParts,type OfflineBookManifestMapping,type WholeFileBookPart} from './book-part-mapping.js';
import type {EmbeddedBookPreparation} from './embedded-book-preparation.js';
import type {OfflineDevices} from './devices.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest=/^[a-f0-9]{64}$/;
const chunkBytes=4*1024*1024,maxPartBytes=128*chunkBytes,maxBookBytes=1024*1024*1024;
type Chunk={size:number;sha256:string};
type Part={id:string;chunks:Chunk[]};
type Request={owner:string;deviceId:string;bookId:string;groupId?:string;proof:Buffer;lease:string;reauthorize:()=>Promise<void>;signal?:AbortSignal};
const unavailable=():never=>{throw Error('Offline book unavailable');};

/** Internal only. Enabled callers must enforce origin, current Members
 * ownership/rate limits and protected signing/snapshot storage. */
export class OfflineBookManifestBuilder {
 private active=false;
 private readonly roots:Map<string,LibraryRoot>;
 constructor(private readonly options:{devices:OfflineDevices;parts:OfflineBookManifestMapping;repository:MediaSourceRepository;roots:readonly LibraryRoot[];snapshots:VerifiedSnapshotPool;openSource?:SecureSourceOpener;prepared?:EmbeddedBookPreparation}){
  this.roots=new Map(options.roots.filter(root=>root.kind==='audiobook'&&root.purpose==='library').map(root=>[root.id,{...root}]));
 }
 // A cheap catalog check only. The actual download still verifies current
 // source files, size, integrity, device and Members authorization.
 async available(bookId:string):Promise<boolean>{
  return uuid.test(bookId)&&!!(await this.options.parts.resolveWholeFileBook(bookId.toLowerCase()))?.length;
 }
 async availability(bookId:string):Promise<{available:boolean;preparation?:'required'}>{
  if(await this.available(bookId)){
   return await this.options.prepared?.needsPreparation(bookId.toLowerCase())?{available:true,preparation:'required'}:{available:true};
  }
  return uuid.test(bookId)&&await this.options.prepared?.eligible(bookId.toLowerCase())
   ? {available:true,preparation:'required'} : {available:false};
 }
 async issue(request:Request):Promise<string>{
  if(this.active||!uuid.test(request.bookId)||!Buffer.isBuffer(request.proof)||request.proof.length!==64||request.signal?.aborted)unavailable();
  const bookId=request.bookId.toLowerCase(),{owner,deviceId,lease,reauthorize,groupId}=request,proof=Buffer.from(request.proof);
  const deadline=AbortSignal.timeout(45_000),signal=request.signal?AbortSignal.any([request.signal,deadline]):deadline;
  this.active=true;
  try{
   await this.options.devices.preflightManifest(owner,deviceId,groupId??bookId,proof,lease);
   signal.throwIfAborted();
   const mapping=await this.options.parts.resolveWholeFileBook(bookId);
   if(!mapping||groupId||await this.options.prepared?.needsPreparation(bookId)){
    const preparation=this.options.prepared;
    const prepared=await preparation?.ready(bookId)??unavailable();
    await reauthorize();signal.throwIfAborted();
    const current=await preparation?.ready(bookId);
    if(current?.revision!==prepared.revision||current.claimId!==prepared.claimId)unavailable();
    const groups=preparation!.groupsFor(bookId,prepared);
    if(!!groups!==!!groupId)unavailable();
    const group=groups?.find(item=>item.id===groupId);
    if(groupId&&!group)unavailable();
    const token=group
     ? await this.options.devices.issueBookGroupManifest(owner,deviceId,group.id,{bookId,revision:prepared.revision,index:group.index,total:groups!.length},group.parts,proof,lease)
     : await this.options.devices.issueBookManifest(owner,deviceId,bookId,prepared.parts.map(part=>part.id),prepared.parts,proof,lease);
    await preparation!.bind(bookId,prepared.revision,token);
    signal.throwIfAborted();return token;
   }
   if(!mapping.length||mapping.length>maxOfflineBookParts||new Set(mapping.map(item=>item.chapterId)).size!==mapping.length||mapping.some(item=>!uuid.test(item.chapterId)||!uuid.test(item.mediaId)))unavailable();
   const parts:Part[]=[];let total=0;
   for(const part of mapping){
    signal.throwIfAborted();
    const result=await this.preparePart(part,maxBookBytes-total,signal);
    parts.push({id:part.chapterId,chunks:result.chunks});total+=result.size;
   }
   // Leave ample overhead for the signer envelope within the 64 KiB range token.
   if(Buffer.byteLength(JSON.stringify({id:bookId,kind:'book',parts}))>45*1024)unavailable();
   await reauthorize();signal.throwIfAborted();
   const current=await this.options.parts.resolveWholeFileBook(bookId);
   if(current?.length!==mapping.length||!mapping.every((part,index)=>part.chapterId===current[index]?.chapterId&&part.mediaId===current[index]?.mediaId))unavailable();
   signal.throwIfAborted();
   return await this.options.devices.issueBookManifest(owner,deviceId,bookId,mapping.map(part=>part.chapterId),parts,proof,lease);
  }finally{this.active=false;}
 }
 private async preparePart(part:WholeFileBookPart,remaining:number,signal:AbortSignal):Promise<{chunks:Chunk[];size:number}>{
  const candidates=await this.options.repository.resolve(part.mediaId);
  const limit=Math.min(remaining,maxPartBytes);
  for(const source of candidates.slice(0,32)){
   signal.throwIfAborted();
   const root=this.roots.get(source.rootId);
   if(!root||source.id!==part.mediaId||source.kind!=='audiobook'||source.availability!=='ready'||!source.contentHash||!digest.test(source.contentHash))continue;
   let original:Awaited<ReturnType<SecureSourceOpener>>|undefined,snapshot:VerifiedSnapshot|undefined;
   try{
    original=await (this.options.openSource??openSecureLibrarySource)(root,source.relativePath);
    if(!Number.isSafeInteger(original.size)||original.size<1||original.size>limit)unavailable();
    snapshot=await this.options.snapshots.prepare(original.handle,source.contentHash,signal);await original.validate?.();
    await original.handle.close();original=undefined;
    const provenance=verifiedSnapshotIdentity(snapshot);
    if(!provenance||provenance.hash!==source.contentHash||provenance.size!==snapshot.size||snapshot.size<1||snapshot.size>limit)unavailable();
    const chunks:Chunk[]=[],buffer=Buffer.alloc(Math.min(chunkBytes,snapshot.size));
    for(let offset=0;offset<snapshot.size;){
     const size=Math.min(chunkBytes,snapshot.size-offset);let read=0;
     while(read<size){
      signal.throwIfAborted();
      const result=await snapshot.handle.read(buffer,read,size-read,offset+read);
      if(!result.bytesRead)unavailable();
      read+=result.bytesRead;
     }
     chunks.push({size,sha256:createHash('sha256').update(buffer.subarray(0,size)).digest('hex')});offset+=size;
    }
    signal.throwIfAborted();
    return {chunks,size:snapshot.size};
   }catch(error){if(signal.aborted||snapshot)throw error;}
   finally{await original?.handle.close().catch(()=>{});if(snapshot)await snapshot.release();}
  }
  return unavailable();
 }
}
