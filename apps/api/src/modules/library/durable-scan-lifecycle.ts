import {randomUUID} from 'node:crypto';
import {assertScanMetadataProfile,knownScanParserPolicies,openScanMetadataRuntime,type ScanMetadataProfile,type ScanMetadataRuntime} from './scan-metadata-profile.js';
import type {PoolClient} from 'pg';
import {DurableScanError,DurableScanStore,type DurableScanJob,type ScanFailureCode} from './durable-scan-store.js';
import {completionReceiptFor,type DurableScanCompletionReceipt} from './durable-scan-receipt.js';
import {durableRootDigest,durableScanEntryLimit,qualifiedDurableScanCapPolicy,runDurableScan,type DurableScanCapPolicy} from './durable-scan-runner.js';
import type {MediaAdmission} from './media-admission.js';
import {ScanEntryLimitError,ScanInventoryLimitError,type LibraryRoot,type ObservedSource,type ReconcileReport,type Scanner} from './scanner.js';

export interface DurableScanStatus {id:string;rootId:string;status:'running'|'interrupted'|'completed';epoch:number;verifiedFiles:number;failureCode:ScanFailureCode|null;receipt?:DurableScanCompletionReceipt}
type WorkerOptions=Parameters<typeof runDurableScan>[0];
type Options={roots:readonly LibraryRoot[];store:DurableScanStore;admission:MediaAdmission;parserVersion:string;audiobookCreditsParserVersion?:string;metadataProfile?:ScanMetadataProfile;capPolicy?:DurableScanCapPolicy;
 reconcile:(client:PoolClient,rootId:string,entries:readonly ObservedSource[],actor:string)=>Promise<ReconcileReport>;
 verifyMount?:ConstructorParameters<typeof Scanner>[0]['verifyMount'];metadataReader?:ConstructorParameters<typeof Scanner>[0]['metadataReader'];persistentMetadataCache?:ConstructorParameters<typeof Scanner>[0]['persistentMetadataCache'];
 reconcileStaged?:(client:PoolClient,rootId:string,entries:AsyncIterable<ObservedSource>,actor:string)=>Promise<ReconcileReport>;
 oversizedPublisher?:WorkerOptions['oversizedPublisher'];
 pruneCompleted?:boolean;reusePreviousMetadataOnResume?:boolean;leaseSeconds?:number;heartbeatMs?:number;run?:(options:WorkerOptions)=>Promise<unknown>};
const publicStatus=(job:DurableScanJob):DurableScanStatus=>{
 const receipt=completionReceiptFor(job);
 return {id:job.id,rootId:job.rootId,status:job.status,epoch:job.epoch,verifiedFiles:job.verifiedFiles,failureCode:job.failureCode,...(receipt?{receipt}:{})};
};

/** Internal lifecycle, wired only when explicitly enabled by trusted config.
 * One local worker prevents waiting scans from exhausting the DB pool. A new
 * epoch walks and hashes the whole root; staging always uses the current epoch. */
export class DurableScanLifecycle {
 private readonly roots:LibraryRoot[];private readonly leaseSeconds:number;private readonly heartbeatMs:number;
 private busy=false;private closed=false;private pending:Promise<unknown>|null=null;
 private active:{controller:AbortController;done:Promise<void>;audiobookLease:Parameters<DurableScanStore['hasCurrentLease']>[0]|null}|null=null;
 constructor(private readonly options:Options){
  if(options.metadataProfile){
   const profile=options.metadataProfile;assertScanMetadataProfile(profile);
   if(options.metadataReader||!(options.parserVersion===profile.plainPolicy||profile.id!=='reuse16-recording-ids-v1'&&options.parserVersion==='metadata-v1')||
      options.audiobookCreditsParserVersion!==(profile.collectCredits?profile.creditsPolicy:undefined)||
      options.persistentMetadataCache&&options.persistentMetadataCache.parserPolicy!==profile.plainPolicy)throw new DurableScanError();
  }
  this.roots=options.roots.map(root=>({...root}));this.leaseSeconds=options.leaseSeconds??60;this.heartbeatMs=options.heartbeatMs??15000;
  if(!Number.isSafeInteger(this.leaseSeconds)||this.leaseSeconds<10||this.leaseSeconds>600||!Number.isSafeInteger(this.heartbeatMs)||this.heartbeatMs<1||this.heartbeatMs>=this.leaseSeconds*1000||new Set(this.roots.map(root=>root.id)).size!==this.roots.length)throw new DurableScanError();
 }
 private root(id:string):LibraryRoot {const root=this.roots.find(value=>value.id===id);if(!root)throw new DurableScanError();return root;}
 private parserVersion(root:LibraryRoot):string{
  return root.kind==='audiobook'?this.options.audiobookCreditsParserVersion??this.options.parserVersion:this.options.parserVersion;
 }
 private reserve<T>(operation:()=>Promise<T>):Promise<T>{
  if(this.closed||this.busy)return Promise.reject(new DurableScanError());this.busy=true;
  const pending=operation();this.pending=pending;
  return pending.finally(()=>{if(this.pending===pending)this.pending=null;if(!this.active)this.busy=false;});
 }
 private async prepareStagingBudget(rootId:string,actorId:string):Promise<void>{
  if(!this.options.pruneCompleted||this.closed)return;
  // At most one earlier completed inventory and 400 pages (100k rows).
  // Bound admission lead time, never run a sweep on startup or after lease loss.
  const deadline=performance.now()+5000;
  const candidate=await this.options.store.completedPruneCandidate(rootId,actorId);
  if(!candidate)return;
  for(let page=0;page<400&&!this.closed&&performance.now()<deadline;page++){
   const batch=await this.options.store.pruneCompletedObservationBatch(candidate);
   if(!batch.remaining)break;
  }
 }
 start(rootId:string,actorId:string):Promise<DurableScanStatus>{
  return this.reserve(async()=>{
   const root=this.root(rootId),workerId=randomUUID();
   await this.prepareStagingBudget(root.id,actorId);
   if(this.closed)throw new DurableScanError();
   const job=await this.options.store.create({rootId,actorId,workerId,configurationDigest:durableRootDigest(root,this.parserVersion(root),this.options.capPolicy),leaseSeconds:this.leaseSeconds});
   if(this.closed){await this.options.store.interrupt({jobId:job.id,actorId,workerId,epoch:job.epoch},'cancelled');throw new DurableScanError();}
   this.launch(job,root);return publicStatus(job);
  });
 }
 resume(jobId:string,actorId:string):Promise<DurableScanStatus>{
  return this.reserve(async()=>{
   const selected=await this.options.store.get(jobId,actorId);if(!selected)throw new DurableScanError();
   const root=this.root(selected.rootId),workerId=randomUUID();
   const configurationDigest=durableRootDigest(root,this.parserVersion(root),this.options.capPolicy);
   if(selected.configurationDigest!==configurationDigest)throw new DurableScanError();
   await this.options.store.recoverExpired(actorId);
   const old=await this.options.store.get(jobId,actorId);
   if(!old||old.status!=='interrupted'||old.configurationDigest!==configurationDigest)throw new DurableScanError();
   await this.prepareStagingBudget(root.id,actorId);
   if(this.closed)throw new DurableScanError();
   const job=await this.options.store.claim({jobId,actorId,workerId,configurationDigest,leaseSeconds:this.leaseSeconds});
   if(this.closed){await this.options.store.interrupt({jobId,actorId,workerId,epoch:job.epoch},'cancelled');throw new DurableScanError();}
   const lease={jobId,actorId,workerId,epoch:job.epoch};
   try{
    const deadline=performance.now()+5000;
    let prepared=false;
    for(let page=0;page<400&&!this.closed&&performance.now()<deadline;page++){
     const batch=await this.options.store.pruneSupersededObservationBatch(lease);
     if(performance.now()>=deadline)throw new DurableScanError('capacity');
     if(!batch.remaining){prepared=true;break;}
    }
    if(this.closed)throw new DurableScanError();
    if(!prepared)throw new DurableScanError('capacity');
   }catch(error){
    await this.options.store.interrupt(lease,this.closed?'cancelled':error instanceof DurableScanError&&error.code==='capacity'?'capacity':'worker_lost');
    throw error;
   }
   this.launch(job,root,this.options.reusePreviousMetadataOnResume===true);return publicStatus(job);
  });
 }
 async status(jobId:string,actorId:string):Promise<DurableScanStatus|null>{
  await this.options.store.recoverExpired(actorId);const job=await this.options.store.get(jobId,actorId);return job?publicStatus(job):null;
 }
 async list(actorId:string):Promise<DurableScanStatus[]>{
  await this.options.store.recoverExpired(actorId);return (await this.options.store.list(actorId)).map(publicStatus);
 }
 async isAudiobookIndexing():Promise<boolean>{
  const active=this.active;
  if(!active?.audiobookLease||this.closed||active.controller.signal.aborted)return false;
  const current=await this.options.store.hasCurrentLease(active.audiobookLease);
  return current&&this.active===active&&!this.closed&&!active.controller.signal.aborted;
 }
 maintenanceBusy():boolean{return this.busy||!!this.active||!!this.pending;}
 async readStagingLimits(actorId:string,jobId?:string){
  const report=await this.options.store.readStagingLimits(actorId,jobId),cap=this.options.capPolicy;
  if(!report)return null;
  let scopedCap=cap;
  if(jobId!==undefined){
   const job=await this.options.store.get(jobId,actorId);
   if(!job)return null;
   const root=this.root(job.rootId);
   // Read-only recognition works on either side of rollback; it does not
   // allow the recognized candidate policy to start or resume on stock.
   const policies=this.options.metadataProfile?knownScanParserPolicies(root.kind):[this.parserVersion(root)];
   if(policies.some(policy=>job.configurationDigest===durableRootDigest(root,policy)))return report;
   if(!policies.some(policy=>job.configurationDigest===durableRootDigest(root,policy,qualifiedDurableScanCapPolicy)))return null;
   scopedCap=qualifiedDurableScanCapPolicy;
  }
  if(scopedCap===undefined)return report;
  return {...report,limits:{...report.limits,scanEntries:durableScanEntryLimit(scopedCap)}};
 }
 readIssues(input:Parameters<DurableScanStore['readIssues']>[0]){return this.options.store.readIssues(input);}
 async discard(jobId:string,actorId:string):Promise<void>{await this.options.store.discard(jobId,actorId);}
 async inspectBlocker(rootId:string,actorId:string){return this.options.store.inspectBlocker(rootId,actorId);}
 async discardAbandoned(rootId:string,actorId:string,jobId:string,epoch:number):Promise<{discarded:true}>{return this.options.store.discardAbandoned(rootId,actorId,jobId,epoch);}
 private launch(job:DurableScanJob,root:LibraryRoot,reusePreviousMetadata=false):void{
  if(!job.workerId)throw new DurableScanError();
  const lease={jobId:job.id,actorId:job.actorId,workerId:job.workerId,epoch:job.epoch},controller=new AbortController();
  let stopped=false,timer:ReturnType<typeof setTimeout>|undefined,renewal:Promise<void>|undefined;
  const abort=()=>{if(!controller.signal.aborted)controller.abort(new Error('Scan worker unavailable'));};
  const schedule=()=>{if(!stopped){timer=setTimeout(()=>{renewal=this.options.store.renew({...lease,leaseSeconds:this.leaseSeconds}).catch(abort).finally(()=>{renewal=undefined;schedule();});},this.heartbeatMs);timer.unref?.();}};
  // Sealing/finalization hold the job row. Stop the competing heartbeat and
  // obtain a bounded longer lease before taking that row lock; the deferred DB
  // check still prevents a commit if this window expires.
  const beforeSeal=async()=>{stopped=true;if(timer)clearTimeout(timer);await renewal;controller.signal.throwIfAborted();await this.options.store.renew({...lease,leaseSeconds:600});controller.signal.throwIfAborted();};
  const run=this.options.run??runDurableScan;
  const done=(async()=>{
   let failure:ScanFailureCode|null=null,runtime:ScanMetadataRuntime|undefined;
   try{
    runtime=this.options.metadataProfile?openScanMetadataRuntime(this.options.metadataProfile,root.kind):undefined;
    await run({root,store:this.options.store,admission:this.options.admission,lease,parserVersion:this.parserVersion(root),capPolicy:this.options.capPolicy,signal:controller.signal,onConnectionLost:abort,beforeSeal,
    verifyMount:this.options.verifyMount,metadataReader:runtime?.reader??this.options.metadataReader,persistentMetadataCache:this.options.persistentMetadataCache,
    oversizedPublisher:this.options.oversizedPublisher,
    ...(root.kind==='audiobook'&&this.options.audiobookCreditsParserVersion?{collectAudiobookCredits:true as const,reusePreviousMetadata:false}:{reusePreviousMetadata}),reconcile:(client,entries)=>this.options.reconcile(client,root.id,entries,job.actorId),
    reconcileStaged:this.options.reconcileStaged?(client,entries)=>this.options.reconcileStaged!(client,root.id,entries,job.actorId):undefined});}
   catch(error){failure=(error instanceof DurableScanError&&error.code==='capacity'||error instanceof ScanInventoryLimitError)?'capacity':this.closed?'cancelled':controller.signal.aborted?'worker_lost':error instanceof ScanEntryLimitError?'entry_limit':'source_error';}
   finally{stopped=true;if(timer)clearTimeout(timer);await renewal?.catch(()=>{});try{await runtime?.close();}catch{failure??='worker_lost';}if(failure)await this.options.store.interrupt(lease,failure).catch(()=>{});this.active=null;this.busy=false;}
  })();
  this.active={controller,done,audiobookLease:root.kind==='audiobook'&&root.purpose==='library'?lease:null};schedule();
 }
 async close():Promise<void>{
  this.closed=true;await this.pending?.catch(()=>{});
  const active=this.active;if(active){active.controller.abort(new Error('Scan worker stopping'));await active.done;}
 }
}
