import type {Pool} from 'pg';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource} from '../media/media-delivery.js';
import {verifiedSnapshotIdentity,type VerifiedSnapshot,type VerifiedSnapshotPool} from '../media/verified-snapshot.js';

export type ProviderSourceBinding={mediaId:string;sourceId:string;contentHash:string};
const issued=Symbol('provider source lease');
export type ProviderSourceLease={readonly binding:Readonly<ProviderSourceBinding>;readonly snapshot:VerifiedSnapshot;
 readonly [issued]:true;release():Promise<void>};
export class ProviderSourceUnavailable extends Error {constructor(){super('Verified provider source unavailable');}}
type ActiveSource={db:Pool;binding:Readonly<ProviderSourceBinding>;snapshot:VerifiedSnapshot;view:VerifiedSnapshot;signal:AbortSignal;
 operation?:{done:Promise<boolean>};cleanupFailed:boolean};
const leases=new WeakMap<ProviderSourceLease,ActiveSource>();
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Internal consumer guard: copied shapes, released snapshots, cancellation and
 * leases from another database cannot authorize a metadata write. */
export function requireActiveProviderSource(lease:ProviderSourceLease,db:Pool):Readonly<ProviderSourceBinding>{
 const active=leases.get(lease);
 if(!active||active.db!==db||active.signal.aborted||lease.binding!==active.binding||lease.snapshot!==active.view||
  verifiedSnapshotIdentity(active.snapshot)?.hash!==active.binding.contentHash||
  verifiedSnapshotIdentity(active.snapshot)?.size!==active.snapshot.size)throw new ProviderSourceUnavailable();
 return active.binding;
}

/** Register one exclusive operation before starting a worker. Revocation reaches
 * it even if its caller supplied a different signal. Cleanup proof must follow
 * actual external-process cleanup; absent proof keeps the snapshot reserved.
 * The source callback cannot release that reservation while operation cleanup
 * remains pending, even if it forgot to await the operation's result. */
export async function withProviderSourceOperation<T>(lease:ProviderSourceLease,db:Pool,signal:AbortSignal,
 work:(operation:{signal:AbortSignal;cleanupComplete():void})=>Promise<T>):Promise<T>{
 requireActiveProviderSource(lease,db);const active=leases.get(lease);
 if(!active||active.operation||active.cleanupFailed||signal.aborted)throw new ProviderSourceUnavailable();
 let finish=(_cleaned:boolean)=>{},cleaned=false;
 const done=new Promise<boolean>(resolve=>{finish=resolve;});active.operation={done};
 const operationSignal=AbortSignal.any([active.signal,signal]);
 try{
  const result=await work({signal:operationSignal,cleanupComplete(){cleaned=true;}});
  if(operationSignal.aborted)throw new ProviderSourceUnavailable();return result;
 }finally{
  active.cleanupFailed=!cleaned;if(cleaned)active.operation=undefined;finish(cleaned);
 }
}

/** Uses the playback pool supplied by guarded startup. No independent pool,
 * path verifier override, provider transport or SQL transaction is created. */
export function createProviderSourceAccess(options:{db:Pool;roots:readonly LibraryRoot[];snapshots:VerifiedSnapshotPool}){
 const roots=new Map(options.roots.filter(root=>root.kind==='track'&&root.purpose==='library').map(root=>[root.id,Object.freeze({...root})]));
 return {async withVerifiedProviderSource<T>(binding:ProviderSourceBinding,signal:AbortSignal,work:(lease:ProviderSourceLease)=>Promise<T>):Promise<T>{
  if(!binding||typeof binding.mediaId!=='string'||!uuid.test(binding.mediaId)||typeof binding.sourceId!=='string'||!uuid.test(binding.sourceId)||
   typeof binding.contentHash!=='string'||!/^[0-9a-f]{64}$/.test(binding.contentHash)||signal.aborted)throw new ProviderSourceUnavailable();
  const pinned=Object.freeze({mediaId:binding.mediaId.toLowerCase(),sourceId:binding.sourceId.toLowerCase(),contentHash:binding.contentHash});
  const row=(await options.db.query<{root_id:string;relative_path:string}>(`
   SELECT s.root_id,s.relative_path FROM media_items m JOIN source_files s ON s.media_item_id=m.id
   JOIN source_metadata_snapshots t ON t.source_file_id=s.id AND t.kind='track' AND t.content_hash=$3
   WHERE m.id=$1 AND s.id=$2 AND m.kind='track' AND m.availability='ready'
    AND m.content_sha256=$3 AND s.content_hash=$3 AND s.present`,[pinned.mediaId,pinned.sourceId,pinned.contentHash])).rows[0];
  const root=row&&roots.get(row.root_id);
  if(!row||!root||signal.aborted)throw new ProviderSourceUnavailable();
  let original:Awaited<ReturnType<typeof openSecureLibrarySource>>|undefined,snapshot:VerifiedSnapshot|undefined,lease:ProviderSourceLease|undefined;
  try{
   original=await openSecureLibrarySource(root,row.relative_path);
   if(signal.aborted)throw new ProviderSourceUnavailable();
   snapshot=await options.snapshots.prepare(original.handle,pinned.contentHash,signal);
   if(signal.aborted||snapshot.size!==original.size)throw new ProviderSourceUnavailable();
   await original.handle.close();original=undefined;
   const held=Object.freeze(snapshot),revocation=new AbortController();let released:Promise<void>|undefined;
   // Preserve the lease's existing snapshot shape, but route snapshot.release()
   // through the same operation drain so it cannot bypass the reservation.
   const view=Object.freeze({handle:held.handle,size:held.size,release:()=>lease!.release()});
   const active:ActiveSource={db:options.db,binding:pinned,snapshot:held,view,
    signal:AbortSignal.any([signal,revocation.signal]),cleanupFailed:false};
   lease=Object.freeze({binding:pinned,snapshot:view,[issued]:true as const,release(){
    if(lease)leases.delete(lease);revocation.abort();
    return released??=(async()=>{
     if(active.operation&&!await active.operation.done||active.cleanupFailed)throw new ProviderSourceUnavailable();
     await held.release();
    })().catch(error=>{released=undefined;throw error;});
   }});
   leases.set(lease,active);
   const result=await work(lease);
   if(signal.aborted)throw new ProviderSourceUnavailable();
   return result;
  }finally{
   try{if(lease)await lease.release();else await snapshot?.release();}
   finally{await original?.handle.close();}
  }
 }};
}
