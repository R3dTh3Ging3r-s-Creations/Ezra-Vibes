import {isNativeUnion} from './root-config.js';
import {orderedInventoryDigest} from './durable-inventory-proof.js';
import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {DurableScanError,DurableScanStore,durableIssueBatchSize,durableStageBatchBytes,stagedObservationBytes,type StagedObservation} from './durable-scan-store.js';
import {stagingObservationSink} from './durable-scan-observer.js';
import {finalizeOversizedReviewSeal,type OversizedReviewSealPublisher} from './oversized-review-seal-finalization.js';
import {Scanner,scanEntryLimit,type LibraryRoot,type ObservedSource,type ReconcileReport,type ScanIssue,type ScanReport} from './scanner.js';
import type {MediaAdmission} from './media-admission.js';

/** Bind a job to the protected root configuration and parser policy. */
export const qualifiedDurableScanCapPolicy='bounded-52050-v1' as const;
export type DurableScanCapPolicy=typeof qualifiedDurableScanCapPolicy;
const candidateEntryLimit:Record<DurableScanCapPolicy,number>={'bounded-52050-v1':52_050};
export function durableScanEntryLimit(capPolicy?:DurableScanCapPolicy):number{
 if(capPolicy===undefined)return scanEntryLimit;
 if(!Object.hasOwn(candidateEntryLimit,capPolicy))throw new DurableScanError();
 return candidateEntryLimit[capPolicy];
}
export function durableRootDigest(root:LibraryRoot,parserVersion:string,capPolicy?:DurableScanCapPolicy):string {
 const binding=isNativeUnion(root)?[root.id,root.identityMode,root.kind,root.purpose,root.branches.map(branch=>[branch.id,branch.canonicalPath,branch.mountPath,branch.expectedFilesystemUuid]),parserVersion]:[root.id,root.canonicalPath,root.mountPath,root.expectedFilesystemUuid,root.kind,root.purpose,parserVersion];
 if(capPolicy!==undefined){
  return createHash('sha256').update(JSON.stringify([...binding,'scan-cap-policy',capPolicy,durableScanEntryLimit(capPolicy)])).digest('hex');
 }
 return createHash('sha256').update(JSON.stringify(binding)).digest('hex');
}

/**
 * Trusted internal runner used by the opt-in durable lifecycle. Every epoch
 * walks and hashes the entire root again; prior parser metadata can only be
 * reused after explicit independent revalidation, never to mark files absent. Its caller owns lease renewal and
 * cooperative cancellation. The legacy scanner does not use this runner.
 */
export async function runDurableScan(options:{
 root:LibraryRoot;store:DurableScanStore;admission:MediaAdmission;
 lease:{jobId:string;actorId:string;workerId:string;epoch:number};parserVersion:string;capPolicy?:DurableScanCapPolicy;
 reusePreviousMetadata?:boolean;collectAudiobookCredits?:true;
 signal?:AbortSignal;onConnectionLost?:(error:Error)=>void;beforeSeal?:()=>Promise<void>;
 verifyMount?:ConstructorParameters<typeof Scanner>[0]['verifyMount'];
 mountGeneration?:ConstructorParameters<typeof Scanner>[0]['mountGeneration'];
 metadataReader?:ConstructorParameters<typeof Scanner>[0]['metadataReader'];
 persistentMetadataCache?:ConstructorParameters<typeof Scanner>[0]['persistentMetadataCache'];
 reconcile:(client:PoolClient,entries:readonly ObservedSource[])=>Promise<ReconcileReport>;
 reconcileStaged?:(client:PoolClient,entries:AsyncIterable<ObservedSource>)=>Promise<ReconcileReport>;
 /** Internal scoped scanner custody; no configured caller enables it. */
 oversizedPublisher?:OversizedReviewSealPublisher;
}):Promise<ScanReport>{
 const root=isNativeUnion(options.root)?{...options.root,branches:options.root.branches.map(branch=>({...branch}))}:{...options.root},lease={...options.lease},parserVersion=options.parserVersion;
 const publisher=options.oversizedPublisher;
 if(publisher&&(!options.reconcileStaged||root.kind!=='audiobook'||root.purpose!=='library'))
  throw new DurableScanError();
 let validateInventory:(()=>Promise<void>)|undefined;
 async function reconcileStagedAndSeal(client:PoolClient,staged:AsyncIterable<ObservedSource>){
  const result=await options.reconcileStaged!(client,staged);
  if(publisher)await finalizeOversizedReviewSeal(client,{...lease,rootId:root.id},publisher);
  await validateInventory?.();
  return result;
 }
 const configurationDigest=durableRootDigest(root,parserVersion,options.capPolicy);
 const job=await options.store.get(lease.jobId,lease.actorId);
 if(!job||job.status!=='running'||job.rootId!==root.id||job.workerId!==lease.workerId||job.epoch!==lease.epoch||job.configurationDigest!==configurationDigest)throw new DurableScanError();
 return options.store.runInventory<ScanReport,ReconcileReport>(lease,root.id,parserVersion,options.admission,async finish=>{
  await options.store.recordIssues({...lease,issues:[]});
  const issues:ScanIssue[]=[];
  const flush=async()=>{
   if(!issues.length)return;options.signal?.throwIfAborted();
   const batch=issues.splice(0,issues.length);await options.store.recordIssues({...lease,issues:batch});
  };
  const proof=options.reconcileStaged?orderedInventoryDigest():undefined;
  const pending:StagedObservation[]=[];
  let pendingBytes=0;
  const flushStage=async()=>{
   if(!proof||!pending.length)return;
   options.signal?.throwIfAborted();
   const firstOrdinal=proof.count-pending.length+1;
   const observations=pending.splice(0,pending.length);
   pendingBytes=0;
   await options.store.stage({...lease,observations,firstOrdinal});
  };
  const scanner=new Scanner({roots:[root],verifyMount:options.verifyMount,mountGeneration:options.mountGeneration,onInventoryReady:validate=>{validateInventory=validate;},metadataReader:options.metadataReader,collectAudiobookCredits:options.collectAudiobookCredits,persistentMetadataCache:options.persistentMetadataCache,signal:options.signal,
   previousMetadata:options.reusePreviousMetadata&&lease.epoch>1&&proof?{
    parserPolicy:parserVersion,read:key=>options.store.readPreviousMetadata({...lease,rootId:root.id,configurationDigest,parserVersion,...key}),
   }:undefined,
   limits:options.capPolicy===undefined?undefined:{maxEntries:durableScanEntryLimit(options.capPolicy)},
   onVerifiedSource:proof?async(source,identity)=>{
    const observation={...source,identity,parserVersion};
    const bytes=stagedObservationBytes(observation);
    if(pending.length&&(pending.length>=32||pendingBytes+bytes>durableStageBatchBytes))await flushStage();
    proof.append(observation);
    pending.push(observation);pendingBytes+=bytes;
   }:stagingObservationSink(options.store,{...lease,parserVersion}),
   reconcileStreamed:proof?async(rootId,count)=>{
    if(rootId!==root.id||count!==proof.count)throw new DurableScanError();
    await flushStage();
    await flush();
    return finish(proof.finish(),(client,staged)=>{
     if(!staged||!options.reconcileStaged)throw new DurableScanError();
     return reconcileStagedAndSeal(client,staged);
    });
   }:undefined,
   persistIssue:async(issue)=>{issues.push(issue);if(issues.length===durableIssueBatchSize)await flush();},
   reconcile:async(rootId,entries)=>{
    if(rootId!==root.id)throw new DurableScanError();
    await flush();
    return finish(entries,async(client,staged)=>{const result=await(staged&&options.reconcileStaged?reconcileStagedAndSeal(client,staged):options.reconcile(client,entries));await validateInventory?.();return result;});
   }});
  try{return await scanner.scanRoot(root.id);}
  catch(error){await flush().catch(()=>{});throw error;}
 },{signal:options.signal,onConnectionLost:options.onConnectionLost,beforeSeal:async()=>{await options.beforeSeal?.();await validateInventory?.();},streamStaged:!!options.reconcileStaged});
}
