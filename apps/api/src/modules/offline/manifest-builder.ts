import {createHash} from 'node:crypto';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource,type MediaSourceRepository,type SecureSourceOpener} from '../media/media-delivery.js';
import {VerifiedSnapshotPool} from '../media/verified-snapshot.js';
import {OfflineDevices,type OfflineTrackSelection} from './devices.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const chunkSize=4*1024*1024,maxBytes=128*chunkSize;
/** Local opt-in candidate: caller supplies verified Members identity and applies
 * request rate/CSRF controls. Original audio is never modified. */
export class OfflineTrackManifestBuilder {
 private readonly roots:Map<string,LibraryRoot>;
 constructor(private readonly options:{devices:OfflineDevices;repository:MediaSourceRepository;roots:readonly LibraryRoot[];snapshots:VerifiedSnapshotPool;openSource?:SecureSourceOpener}){
  this.roots=new Map(options.roots.filter(root=>root.kind==='track'&&root.purpose==='library').map(root=>[root.id,{...root}]));
 }
 async issue(owner:string,deviceId:string,mediaId:string,proof:Buffer,lease:string,reauthorize:()=>Promise<void>,signal?:AbortSignal):Promise<string>{
  if(!uuid.test(mediaId)||signal?.aborted)throw Error('Offline media unavailable');const id=mediaId.toLowerCase();
  await this.options.devices.preflightManifest(owner,deviceId,id,proof,lease);
  const sources=await this.options.repository.resolve(id);
  for(const source of sources.slice(0,32)){
   if(signal?.aborted)throw Error('Offline media unavailable');
   const root=this.roots.get(source.rootId);
   if(!root||source.id.toLowerCase()!==id||source.kind!=='track'||source.availability!=='ready'||!source.contentHash||!/^[a-f0-9]{64}$/.test(source.contentHash))continue;
   let original:Awaited<ReturnType<SecureSourceOpener>>|undefined,snapshot:Awaited<ReturnType<VerifiedSnapshotPool['prepare']>>|undefined;
   try{
    original=await (this.options.openSource??openSecureLibrarySource)(root,source.relativePath);
    if(!Number.isSafeInteger(original.size)||original.size<1||original.size>maxBytes)throw Error('Offline media unavailable');
    snapshot=await this.options.snapshots.prepare(original.handle,source.contentHash,signal);await original.validate?.();await original.handle.close();original=undefined;
    if(snapshot.size<1||snapshot.size>maxBytes||signal?.aborted)throw Error('Offline media unavailable');
    const chunks:Array<{size:number;sha256:string}>=[],buffer=Buffer.alloc(chunkSize);let offset=0;
    while(offset<snapshot.size){
     if(signal?.aborted)throw Error('Offline media unavailable');const size=Math.min(chunkSize,snapshot.size-offset);let read=0;
     while(read<size){const result=await snapshot.handle.read(buffer,read,size-read,offset+read);if(!result.bytesRead||signal?.aborted)throw Error('Offline media unavailable');read+=result.bytesRead;}
     chunks.push({size,sha256:createHash('sha256').update(buffer.subarray(0,size)).digest('hex')});offset+=size;
    }
    const selection:OfflineTrackSelection={id,kind:'track',parts:[{id,chunks}]};
    if(signal?.aborted)throw Error('Offline media unavailable');await reauthorize();if(signal?.aborted)throw Error('Offline media unavailable');return await this.options.devices.issueManifest(owner,deviceId,selection,proof,lease);
   }catch(error){
    // A failed or revoked device proof must never fall through to another copy.
    if(signal?.aborted)throw Error('Offline media unavailable');
    if(snapshot)throw error;
   }finally{await original?.handle.close().catch(()=>{});if(snapshot)await snapshot.release();}
  }
  throw Error('Offline media unavailable');
 }
}
