import {orderedInventoryDigest,type OrderedInventoryProof} from './durable-inventory-proof.js';
import {assertNoPendingPublication} from '../uploads/publication-reservations.js';
import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import type {JsonValue} from './media-types.js';
import type {MediaAdmission} from './media-admission.js';
import {scanEntryLimit,type ObservedSource,type ScanIssue} from './scanner.js';

// Internal persistence primitive only. It does not run scans, trust a staged
// observation, or publish/mark missing any catalog data. Future authenticated
// handlers must derive actorProfileId from requireAdmin, and scanner callers
// must revalidate configured roots and opened descriptors on each generation.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest=/^[a-f0-9]{64}$/;
const rootPattern=/^[a-z0-9][a-z0-9-]{0,63}$/;
const version=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const unsigned=/^(?:0|[1-9][0-9]{0,19})$/;
const signed=/^-?(?:0|[1-9][0-9]{0,19})$/;
const maxJobs=100,maxRows=100000,maxBytes=256*1024*1024,maxJobBytes=128*1024*1024,maxBatch=250,maxBatchBytes=5*1024*1024,maxMetadataBytes=4*1024*1024;

const stagingLimits=Object.freeze({scanEntries:scanEntryLimit,perJobRows:maxRows,perJobBytes:maxJobBytes,sharedJobs:maxJobs,sharedRows:maxRows,sharedBytes:maxBytes});
export interface ScanStagingLimits {limits:typeof stagingLimits;ownJob?:{stagedRows:number;stagedBytes:number;remainingJobRows:number;remainingJobBytes:number}}

export class DurableScanError extends Error { constructor(readonly code:'unavailable'|'capacity'='unavailable'){super('Scan staging unavailable');} }
export type ScanFailureCode='capacity'|'worker_lost'|'cancelled'|'source_error'|'entry_limit';
export interface ScanFileIdentity {device:string;inode:string;size:string;mtimeNs:string;ctimeNs:string}
export interface StagedObservation {relativePath:string;contentHash:string;kind:'track'|'audiobook';title:string;metadata:JsonValue;parserVersion:string;identity:ScanFileIdentity}
type PreviousMetadataKey=Pick<StagedObservation,'relativePath'|'contentHash'|'kind'|'parserVersion'|'identity'> & {rootId:string;configurationDigest:string};
interface StoredObservation extends StagedObservation {payloadBytes:number;metadataJson:string;identityJson:string}
export interface DurableScanJob {id:string;rootId:string;actorId:string;workerId:string|null;configurationDigest:string;epoch:number;status:'running'|'interrupted'|'completed';leaseExpiresAt:string|null;verifiedFiles:number;completedAt?:string;failureCode:ScanFailureCode|null}
type Row={id:string;root_id:string;actor_profile_id:string;worker_id:string|null;configuration_digest:string;epoch:string;status:'running'|'interrupted'|'completed';lease_expires_at:Date|null;failure_code:ScanFailureCode|null;staged_rows:number;staged_bytes:string;epoch_rows?:number;updated_at?:Date;live?:boolean};
type StoredIssue=ScanIssue & {pathTruncated:boolean};
const issueReasons=new Set<ScanIssue['reason']>(['unsupported_audio','unsupported_wma','invalid_audio','metadata_limit','metadata_timeout']);
const issueSampleLimit=25,cleanupBatchSize=250;
export const durableIssueBatchSize=32;
type Lease={jobId:string;actorId:string;workerId:string;epoch:number};
const id=(value:unknown):value is string=>typeof value==='string'&&uuid.test(value);
const leaseSeconds=(value:unknown):value is number=>Number.isSafeInteger(value)&&typeof value==='number'&&value>=10&&value<=600;
const epoch=(value:unknown):value is number=>Number.isSafeInteger(value)&&typeof value==='number'&&value>=1;
const validPath=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=4000&&!value.startsWith('/')&&!/[\\\u0000-\u001f\u007f]/.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!part.includes(':'));
function json(value:unknown,max:number):string {
 const ancestors=new Set<object>();let nodes=0;
 const validate=(item:unknown,depth:number):void=>{
  if(++nodes>100000||depth>64)throw new DurableScanError();
  if(item===null||typeof item==='boolean')return;
  if(typeof item==='string'){if(item.includes('\0'))throw new DurableScanError();return;}
  if(typeof item==='number'){if(!Number.isFinite(item))throw new DurableScanError();return;}
  if(typeof item!=='object'||ancestors.has(item))throw new DurableScanError();
  const prototype=Object.getPrototypeOf(item);
  if(!Array.isArray(item)&&prototype!==Object.prototype&&prototype!==null)throw new DurableScanError();
  if(Object.getOwnPropertySymbols(item).length)throw new DurableScanError();
  ancestors.add(item);
  if(Array.isArray(item)){
   if(Object.keys(item).length!==item.length)throw new DurableScanError();
   for(let index=0;index<item.length;index++){if(!Object.hasOwn(item,index))throw new DurableScanError();validate(item[index],depth+1);}
  }else for(const [key,entry] of Object.entries(item)){
   if(key.includes('\0'))throw new DurableScanError();validate(entry,depth+1);
  }
  ancestors.delete(item);
 };
 validate(value,0);
 let encoded:string|undefined;try{encoded=JSON.stringify(value);}catch{throw new DurableScanError();}
 if(encoded===undefined||encoded.includes('\\u0000'))throw new DurableScanError();
 if(Buffer.byteLength(encoded,'utf8')>max)throw new DurableScanError(max===maxMetadataBytes?'capacity':'unavailable');
 return encoded;
}
function validIdentity(i:ScanFileIdentity):boolean {
 return !!i&&typeof i==='object'&&!Array.isArray(i)&&Object.keys(i).sort().join()==='ctimeNs,device,inode,mtimeNs,size'&&
   [i.device,i.inode,i.size].every(value=>typeof value==='string'&&unsigned.test(value))&&
   [i.mtimeNs,i.ctimeNs].every(value=>typeof value==='string'&&signed.test(value));
}
function prepare(input:StagedObservation):StoredObservation {
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join()!=='contentHash,identity,kind,metadata,parserVersion,relativePath,title'||!validPath(input.relativePath)||typeof input.contentHash!=='string'||!digest.test(input.contentHash)||!['track','audiobook'].includes(input.kind)||typeof input.title!=='string'||!input.title.trim()||input.title.length>1024||/[\u0000-\u001f\u007f]/.test(input.title)||typeof input.parserVersion!=='string'||!version.test(input.parserVersion))throw new DurableScanError();
 const i=input.identity;
 if(!validIdentity(i))throw new DurableScanError();
 const metadataJson=json(input.metadata,maxMetadataBytes),identityJson=json(i,2048);
 // Account encoded values and conservative fixed row/index overhead. Logical
 // quotas bound retained content; Postgres WAL and MVCC bloat need operations.
 const payloadBytes=512+Buffer.byteLength(input.relativePath,'utf8')+Buffer.byteLength(input.title,'utf8')+Buffer.byteLength(input.parserVersion,'utf8')+Buffer.byteLength(metadataJson,'utf8')+Buffer.byteLength(identityJson,'utf8')+64;
 return {...input,metadataJson,identityJson,payloadBytes};
}
export const durableStageBatchBytes=maxBatchBytes;
export const stagedObservationBytes=(input:StagedObservation):number=>prepare(input).payloadBytes;
function mapped(row:Row):DurableScanJob {
 const n=Number(row.epoch);if(!epoch(n))throw new DurableScanError();
 return {id:row.id,rootId:row.root_id,actorId:row.actor_profile_id,workerId:row.worker_id,configurationDigest:row.configuration_digest,epoch:n,status:row.status,leaseExpiresAt:row.lease_expires_at?.toISOString()??null,verifiedFiles:row.epoch_rows??0,...(row.status==='completed'&&row.updated_at?{completedAt:row.updated_at.toISOString()}:{}),failureCode:row.failure_code??null};
}

export class DurableScanStore {
 private readonly roots:string[];
 constructor(private readonly database:Pool,roots:readonly string[]){
  if(!Array.isArray(roots)||roots.length>32||roots.some(root=>typeof root!=='string'||!rootPattern.test(root))||new Set(roots).size!==roots.length)throw new DurableScanError();
  this.roots=[...roots];
 }
 private async tx<T>(operation:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.database.connect();let connectionFailure:Error|undefined;
  const onError=(error:Error)=>{connectionFailure??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const result=await operation(client);if(connectionFailure)throw connectionFailure;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{connectionFailure??=new Error('Database unavailable');});throw error;}
  finally{client.release(connectionFailure);client.off('error',onError);}
 }
 private validLease(value:Lease){if(!value||!id(value.jobId)||!id(value.actorId)||!id(value.workerId)||!epoch(value.epoch))throw new DurableScanError();}
 async create(input:{rootId:string;actorId:string;workerId:string;configurationDigest:string;leaseSeconds:number}):Promise<DurableScanJob>{
  if(!input||!this.roots.includes(input.rootId)||!id(input.actorId)||!id(input.workerId)||typeof input.configurationDigest!=='string'||!digest.test(input.configurationDigest)||!leaseSeconds(input.leaseSeconds))throw new DurableScanError();
  return this.tx(async client=>{
   // Profile lock precedes budget, matching account deletion and preventing
   // a job from being created after its owner is removed or demoted.
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[input.actorId]);
   if(!actor.rowCount)throw new DurableScanError();
   const budget=await client.query<{jobs:number}>('SELECT jobs FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE');
   if(!budget.rows[0])throw new DurableScanError();if(budget.rows[0].jobs>=maxJobs)throw new DurableScanError('capacity');
   const result=await client.query<Row>(`INSERT INTO library_scan_jobs(id,root_id,actor_profile_id,worker_id,configuration_digest,epoch,status,lease_expires_at)
     VALUES($1,$2,$3,$4,$5,1,'running',clock_timestamp()+$6::integer*interval '1 second')
     ON CONFLICT DO NOTHING RETURNING *`,[randomUUID(),input.rootId,input.actorId,input.workerId,input.configurationDigest,input.leaseSeconds]);
   if(!result.rows[0])throw new DurableScanError();
   await client.query('UPDATE library_scan_staging_budget SET jobs=jobs+1 WHERE singleton=true');
   return mapped(result.rows[0]);
  });
 }
 async hasCurrentLease(input:Lease):Promise<boolean>{
  this.validLease(input);
  const result=await this.database.query(`SELECT 1 FROM library_scan_jobs
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND root_id=ANY($5::text[])
      AND status='running' AND lease_expires_at>clock_timestamp()`,[input.jobId,input.actorId,input.workerId,input.epoch,this.roots]);
  return result.rowCount===1;
 }
 // Migration 046 freezes the historical count before storage cleanup. Whole-row
 // lookup also works with the prior schema, which does not have that column.
 async get(jobId:string,actorId:string):Promise<DurableScanJob|null>{
  if(!id(jobId)||!id(actorId))throw new DurableScanError();
  const result=await this.database.query<Row>('SELECT j.*,COALESCE((to_jsonb(j)->>\'completed_verified_files\')::int,(SELECT count(*)::int FROM library_scan_observations o WHERE o.job_id=j.id AND o.epoch=j.epoch)) AS epoch_rows FROM library_scan_jobs j WHERE j.id=$1 AND j.actor_profile_id=$2 AND j.root_id=ANY($3::text[])',[jobId,actorId,this.roots]);
  return result.rows[0]?mapped(result.rows[0]):null;
 }
 async list(actorId:string):Promise<DurableScanJob[]>{
  if(!id(actorId))throw new DurableScanError();
  const result=await this.database.query<Row>('SELECT j.*,COALESCE((to_jsonb(j)->>\'completed_verified_files\')::int,(SELECT count(*)::int FROM library_scan_observations o WHERE o.job_id=j.id AND o.epoch=j.epoch)) AS epoch_rows FROM library_scan_jobs j WHERE j.actor_profile_id=$1 AND j.root_id=ANY($2::text[]) ORDER BY j.created_at DESC,j.id DESC LIMIT 100',[actorId,this.roots]);
  return result.rows.map(mapped);
 }
 async readStagingLimits(actorId:string,jobId?:string):Promise<ScanStagingLimits|null>{
  if(!id(actorId)||jobId!==undefined&&!id(jobId))throw new DurableScanError();
  if(jobId===undefined)return {limits:stagingLimits};
  const {rows:[row]}=await this.database.query<{staged_rows:number;staged_bytes:string}>(
   'SELECT staged_rows,staged_bytes FROM library_scan_jobs WHERE id=$1 AND actor_profile_id=$2 AND root_id=ANY($3::text[])',[jobId,actorId,this.roots]);
  if(!row)return null;
  const stagedRows=row.staged_rows,stagedBytes=Number(row.staged_bytes);
  return {limits:stagingLimits,ownJob:{stagedRows,stagedBytes,remainingJobRows:maxRows-stagedRows,remainingJobBytes:maxJobBytes-stagedBytes}};
 }
 /** Called only by trusted admin machinery; never expire another actor's work. */
 async recoverExpired(actorId:string):Promise<number>{
  if(!id(actorId))throw new DurableScanError();
  const result=await this.database.query(`UPDATE library_scan_jobs SET status='interrupted',failure_code='worker_lost',worker_id=NULL,lease_expires_at=NULL,inventory_sealed=false,updated_at=clock_timestamp()
    WHERE actor_profile_id=$1 AND root_id=ANY($2::text[]) AND status='running' AND lease_expires_at<=clock_timestamp()`,[actorId,this.roots]);
  return result.rowCount??0;
 }
 async claim(input:{jobId:string;actorId:string;workerId:string;configurationDigest:string;leaseSeconds:number}):Promise<DurableScanJob>{
  if(!input||!id(input.jobId)||!id(input.actorId)||!id(input.workerId)||typeof input.configurationDigest!=='string'||!digest.test(input.configurationDigest)||!leaseSeconds(input.leaseSeconds))throw new DurableScanError();
  return this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[input.actorId]);if(!actor.rowCount)throw new DurableScanError();
   const result=await client.query<Row>(`UPDATE library_scan_jobs SET worker_id=$3,epoch=epoch+1,status='running',failure_code=NULL,inventory_sealed=false,lease_expires_at=clock_timestamp()+$5::integer*interval '1 second',updated_at=clock_timestamp()
     WHERE id=$1 AND actor_profile_id=$2 AND root_id=ANY($6::text[]) AND configuration_digest=$4 AND status='interrupted' AND epoch<9007199254740991 RETURNING *`,[input.jobId,input.actorId,input.workerId,input.configurationDigest,input.leaseSeconds,this.roots]);
   if(!result.rows[0])throw new DurableScanError();
   await client.query('DELETE FROM library_scan_issue_summaries WHERE job_id=$1',[input.jobId]);
   return mapped(result.rows[0]);
  });
 }
 async recordIssues(input:Lease & {issues:readonly ScanIssue[]}):Promise<void>{
  this.validLease(input);
  if(!Array.isArray(input.issues)||input.issues.length>durableIssueBatchSize)throw new DurableScanError();
  const additions=input.issues.map((issue:ScanIssue)=>{
   if(!issue||!issueReasons.has(issue.reason)||typeof issue.relativePath!=='string'||!issue.relativePath||issue.relativePath[0]==='/'||issue.relativePath.split('/').some(part=>!part||part==='.'||part==='..'))throw new DurableScanError();
   const relativePath=Buffer.from(issue.relativePath.slice(0,1024),'utf8').toString('utf8').replace(/[\u0000-\u001f\u007f]/g,'�');
   return {relativePath,reason:issue.reason,pathTruncated:issue.relativePath.length>1024};
  });
  await this.tx(async client=>{
   const job=await client.query(`SELECT id FROM library_scan_jobs
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND root_id=ANY($5::text[])
      AND status='running' AND NOT inventory_sealed AND lease_expires_at>clock_timestamp() FOR UPDATE`,
    [input.jobId,input.actorId,input.workerId,input.epoch,this.roots]);
   if(job.rowCount!==1)throw new DurableScanError();
   const saved=(await client.query<{total:number;samples:StoredIssue[]}>(
    'SELECT total,samples FROM library_scan_issue_summaries WHERE job_id=$1 AND epoch=$2',[input.jobId,input.epoch])).rows[0];
   const total=(saved?.total??0)+additions.length;
   if(total>1000000)throw new DurableScanError('capacity');
   const samples=[...(saved?.samples??[]),...additions].slice(0,issueSampleLimit);
   await client.query(`INSERT INTO library_scan_issue_summaries (job_id,epoch,total,samples) VALUES($1,$2,$3,$4::jsonb)
    ON CONFLICT (job_id) DO UPDATE SET epoch=EXCLUDED.epoch,total=EXCLUDED.total,samples=EXCLUDED.samples`,
    [input.jobId,input.epoch,total,JSON.stringify(samples)]);
  });
 }
 async readIssues(input:{jobId:string;actorId:string;epoch:number;limit:number;after?:number}){
  const offset=input.after??0;
  if(!id(input.jobId)||!id(input.actorId)||!epoch(input.epoch)||!Number.isInteger(input.limit)||input.limit<1||input.limit>issueSampleLimit||!Number.isInteger(offset)||offset<0||offset>=issueSampleLimit)throw new DurableScanError();
  const row=(await this.database.query<{status:DurableScanJob['status'];total:number|null;samples:StoredIssue[]|null}>(`
   SELECT j.status,i.total,i.samples FROM library_scan_jobs j
   LEFT JOIN library_scan_issue_summaries i ON i.job_id=j.id AND i.epoch=j.epoch
   WHERE j.id=$1 AND j.actor_profile_id=$2 AND j.epoch=$3 AND j.root_id=ANY($4::text[])`,
   [input.jobId,input.actorId,input.epoch,this.roots])).rows[0];
  if(!row)return null;
  const samples=row.samples??[],total=row.total??0,end=offset+input.limit;
  return {epoch:input.epoch,status:row.status,available:row.total!==null,total,truncated:total>samples.length,items:samples.slice(offset,end),
   nextCursor:end<samples.length?String(end):null};
 }
 async renew(input:Lease & {leaseSeconds:number}):Promise<void>{
  this.validLease(input);if(!leaseSeconds(input.leaseSeconds))throw new DurableScanError();
  const result=await this.database.query(`UPDATE library_scan_jobs SET lease_expires_at=clock_timestamp()+$5::integer*interval '1 second',updated_at=clock_timestamp()
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND lease_expires_at>clock_timestamp() AND root_id=ANY($6::text[])`,[input.jobId,input.actorId,input.workerId,input.epoch,input.leaseSeconds,this.roots]);
  if(result.rowCount!==1)throw new DurableScanError();
 }
 /** A failed worker may release only its own still-running epoch. */
 async interrupt(input:Lease,reason:ScanFailureCode='worker_lost'):Promise<boolean>{
  this.validLease(input);
  if(!['capacity','worker_lost','cancelled','source_error','entry_limit'].includes(reason))throw new DurableScanError();
  const result=await this.database.query(`UPDATE library_scan_jobs SET status='interrupted',failure_code=$6,worker_id=NULL,lease_expires_at=NULL,inventory_sealed=false,updated_at=clock_timestamp()
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND root_id=ANY($5::text[])`,[input.jobId,input.actorId,input.workerId,input.epoch,this.roots,reason]);
  return result.rowCount===1;
 }
 /** Parser-only candidate, never a publication or traversal checkpoint. The
  * caller must independently open, hash and revalidate the current handle.
  * This read only matches one row of the immediately preceding epoch. A later
  * lease change cannot publish this data: current staging and seal re-fence it. */
 async readPreviousMetadata(input:Lease & PreviousMetadataKey):Promise<Pick<StagedObservation,'title'|'metadata'>|undefined>{
  this.validLease(input);
  if(input.epoch===1||!this.roots.includes(input.rootId)||!digest.test(input.configurationDigest)||
     !validPath(input.relativePath)||!digest.test(input.contentHash)||!version.test(input.parserVersion)||
     !['track','audiobook'].includes(input.kind)||!validIdentity(input.identity))return undefined;
  const row=(await this.database.query<{title:string;metadata:JsonValue}>(
   'SELECT o.title,o.metadata FROM library_scan_jobs j JOIN library_scan_observations o ON o.job_id=j.id AND o.epoch=j.epoch-1 AND o.relative_path=$7 '+
   "WHERE j.id=$1 AND j.actor_profile_id=$2 AND j.worker_id=$3 AND j.epoch=$4 AND j.root_id=$5 AND j.configuration_digest=$6 "+
   "AND j.status='running' AND NOT j.inventory_sealed AND j.lease_expires_at>clock_timestamp() "+
   'AND o.content_hash=$8 AND o.kind=$9 AND o.parser_version=$10 AND o.identity=$11::jsonb',
   [input.jobId,input.actorId,input.workerId,input.epoch,input.rootId,input.configurationDigest,input.relativePath,
    input.contentHash,input.kind,input.parserVersion,JSON.stringify(input.identity)])).rows[0];
  if(!row)return undefined;
  const checked=prepare({relativePath:input.relativePath,contentHash:input.contentHash,kind:input.kind,parserVersion:input.parserVersion,identity:input.identity,...row});
  return {title:checked.title,metadata:checked.metadata};
 }
 async stage(input:Lease & {observations:StagedObservation[];firstOrdinal?:number}):Promise<void>{
  this.validLease(input);
  if(!Array.isArray(input.observations)||input.observations.length<1)throw new DurableScanError();
  if(input.observations.length>maxBatch)throw new DurableScanError('capacity');
  if(input.firstOrdinal!==undefined&&(!Number.isSafeInteger(input.firstOrdinal)||input.firstOrdinal<1||input.firstOrdinal+input.observations.length-1>maxRows))throw new DurableScanError();
  const ordinals=input.observations.map((_item,index)=>input.firstOrdinal===undefined?null:input.firstOrdinal+index);
  const items=input.observations.map(prepare);
  if(new Set(items.map(item=>item.relativePath)).size!==items.length)throw new DurableScanError();
  if(items.reduce((sum,item)=>sum+item.payloadBytes,0)>maxBatchBytes)throw new DurableScanError('capacity');
  await this.tx(async client=>{
   // All accounting writers acquire budget before job, including discard.
   const budget=(await client.query<{jobs:number;rows:number;payload_bytes:string}>('SELECT jobs,rows,payload_bytes FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE')).rows[0];
   if(!budget)throw new DurableScanError();
   const job=(await client.query<Row>(`SELECT *,lease_expires_at>clock_timestamp() AS live FROM library_scan_jobs
     WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND NOT inventory_sealed AND root_id=ANY($5::text[]) FOR UPDATE`,[input.jobId,input.actorId,input.workerId,input.epoch,this.roots])).rows[0];
   if(!job?.live)throw new DurableScanError();
   const previous=await client.query<{relative_path:string;payload_bytes:number}>('SELECT relative_path,payload_bytes FROM library_scan_observations WHERE job_id=$1 AND epoch=$2 AND relative_path=ANY($3::text[])',[input.jobId,input.epoch,items.map(item=>item.relativePath)]);
   const old=new Map(previous.rows.map(row=>[row.relative_path,row.payload_bytes]));
   const addedRows=items.filter(item=>!old.has(item.relativePath)).length;
   const addedBytes=items.reduce((sum,item)=>sum+item.payloadBytes-(old.get(item.relativePath)??0),0);
   if(budget.rows+addedRows>maxRows||Number(budget.payload_bytes)+addedBytes>maxBytes||job.staged_rows+addedRows>maxRows||Number(job.staged_bytes)+addedBytes>maxJobBytes)throw new DurableScanError('capacity');
   await client.query(`INSERT INTO library_scan_observations(job_id,epoch,relative_path,content_hash,kind,title,metadata,parser_version,identity,payload_bytes,traversal_ordinal)
     SELECT $1,$2,* FROM UNNEST($3::text[],$4::text[],$5::text[],$6::text[],$7::jsonb[],$8::text[],$9::jsonb[],$10::integer[],$11::integer[])
     ON CONFLICT(job_id,epoch,relative_path) DO UPDATE SET content_hash=EXCLUDED.content_hash,kind=EXCLUDED.kind,title=EXCLUDED.title,metadata=EXCLUDED.metadata,parser_version=EXCLUDED.parser_version,identity=EXCLUDED.identity,payload_bytes=EXCLUDED.payload_bytes,traversal_ordinal=EXCLUDED.traversal_ordinal`,
     [input.jobId,input.epoch,items.map(x=>x.relativePath),items.map(x=>x.contentHash),items.map(x=>x.kind),items.map(x=>x.title),items.map(x=>x.metadataJson),items.map(x=>x.parserVersion),items.map(x=>x.identityJson),items.map(x=>x.payloadBytes),ordinals]);
   const checked=await client.query(`UPDATE library_scan_jobs SET staged_rows=staged_rows+$5,staged_bytes=staged_bytes+$6,updated_at=clock_timestamp()
     WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND NOT inventory_sealed AND lease_expires_at>clock_timestamp() AND root_id=ANY($7::text[])`,[input.jobId,input.actorId,input.workerId,input.epoch,addedRows,addedBytes,this.roots]);
   if(checked.rowCount!==1)throw new DurableScanError();
   await client.query('UPDATE library_scan_staging_budget SET rows=rows+$1,payload_bytes=payload_bytes+$2 WHERE singleton=true',[addedRows,addedBytes]);
  });
 }
 /** Trusted callers may seal only after a complete traversal; no path cursor or
  * staged row itself proves completeness. A new epoch must traverse and seal anew. */
 async seal(input:Lease):Promise<void>{
  this.validLease(input);
  const result=await this.database.query(`UPDATE library_scan_jobs SET inventory_sealed=true,updated_at=clock_timestamp()
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND NOT inventory_sealed AND lease_expires_at>clock_timestamp() AND root_id=ANY($5::text[])`,[input.jobId,input.actorId,input.workerId,input.epoch,this.roots]);
  if(result.rowCount!==1)throw new DurableScanError();
 }
 /** Isolated finalization contract. Callback is trusted internal code and must
  * use only this transaction, not commit or access staged rows on another
  * connection. Only a fully revalidated, sealed inventory can be published.
  * Admission returns only after commit; no production scanner calls this yet. */
 async finalize<T>(input:Lease,admission:MediaAdmission,publish:(client:PoolClient)=>Promise<T>):Promise<T>{
  this.validLease(input);
  return admission.run(client=>this.prepareFinalization(input,client,publish));
 }
 private async prepareFinalization<T>(input:Lease,client:PoolClient,publish:(client:PoolClient)=>Promise<T>,rootId?:string):Promise<T>{
   const job=await client.query(`SELECT id FROM library_scan_jobs
     WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND inventory_sealed AND lease_expires_at>clock_timestamp() AND root_id=ANY($5::text[]) AND ($6::text IS NULL OR root_id=$6) FOR UPDATE`,[input.jobId,input.actorId,input.workerId,input.epoch,this.roots,rootId??null]);
   if(job.rowCount!==1)throw new DurableScanError();
   const result=await publish(client);
   const finished=await client.query(`UPDATE library_scan_jobs j SET status='completed',updated_at=clock_timestamp(),
     completed_verified_files=(SELECT count(*)::int FROM library_scan_observations o WHERE o.job_id=j.id AND o.epoch=j.epoch)
     WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND status='running' AND inventory_sealed AND lease_expires_at>clock_timestamp() AND root_id=ANY($5::text[]) AND ($6::text IS NULL OR root_id=$6)`,[input.jobId,input.actorId,input.workerId,input.epoch,this.roots,rootId??null]);
   if(finished.rowCount!==1)throw new DurableScanError();
   return result;
 }
 /** Compare the entire current generation under the same row lock used by
  * staging. The seal and comparison are atomic against concurrent writers. */
 private async sealMatching(input:Lease,rootId:string,parserVersion:string,entries:readonly ObservedSource[]):Promise<void>{
  if(!this.roots.includes(rootId)||!version.test(parserVersion)||new Set(entries.map(item=>item.relativePath)).size!==entries.length)throw new DurableScanError();
  if(entries.length>maxRows)throw new DurableScanError('capacity');
  await this.tx(async client=>{
   const job=await client.query(`SELECT id FROM library_scan_jobs WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND root_id=$5 AND status='running' AND NOT inventory_sealed AND lease_expires_at>clock_timestamp() FOR UPDATE`,[input.jobId,input.actorId,input.workerId,input.epoch,rootId]);
   if(job.rowCount!==1)throw new DurableScanError();
   const total=await client.query<{n:number}>('SELECT count(*)::integer AS n FROM library_scan_observations WHERE job_id=$1 AND epoch=$2',[input.jobId,input.epoch]);
   if(total.rows[0].n!==entries.length)throw new DurableScanError();
   for(let offset=0;offset<entries.length;){
    const batch:ObservedSource[]=[],metadata:string[]=[];let bytes=0;
    while(offset<entries.length&&batch.length<maxBatch){
     const item=entries[offset]!,encoded=json(item.metadata,maxMetadataBytes);
     const size=Buffer.byteLength(encoded)+Buffer.byteLength(item.relativePath)+Buffer.byteLength(item.title)+1024;
     if(size>maxBatchBytes)throw new DurableScanError('capacity');
     if(batch.length&&bytes+size>maxBatchBytes)break;
     batch.push(item);metadata.push(encoded);bytes+=size;offset++;
    }
    const match=await client.query<{n:number}>(`SELECT count(*)::integer AS n FROM UNNEST($3::text[],$4::text[],$5::text[],$6::text[],$7::jsonb[]) AS e(relative_path,content_hash,kind,title,metadata)
      JOIN library_scan_observations o ON o.job_id=$1 AND o.epoch=$2 AND o.relative_path=e.relative_path AND o.content_hash=e.content_hash AND o.kind=e.kind AND o.title=e.title AND o.metadata=e.metadata AND o.parser_version=$8`,
      [input.jobId,input.epoch,batch.map(x=>x.relativePath),batch.map(x=>x.contentHash),batch.map(x=>x.kind),batch.map(x=>x.title),metadata,parserVersion]);
    if(match.rows[0].n!==batch.length)throw new DurableScanError();
   }
   const sealed=await client.query(`UPDATE library_scan_jobs SET inventory_sealed=true,updated_at=clock_timestamp() WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND root_id=$5 AND status='running' AND NOT inventory_sealed AND lease_expires_at>clock_timestamp()`,[input.jobId,input.actorId,input.workerId,input.epoch,rootId]);
   if(sealed.rowCount!==1)throw new DurableScanError();
  });
 }
 /** Called only within the admission transaction after it locks the sealed
  * job row. Preserve the scanner's exact publication order, not disk page
  * order: the first and last occurrence of duplicate hashes are observable. */
 private async *streamSealed(client:PoolClient,input:Lease,paths:readonly string[],signal?:AbortSignal):AsyncGenerator<ObservedSource>{
  for(let offset=0;offset<paths.length;){
   signal?.throwIfAborted();
   const candidates=paths.slice(offset,offset+maxBatch);
   const page=await client.query<{relative_path:string;content_hash:string;kind:ObservedSource['kind'];title:string;metadata:JsonValue}>(`
    WITH admitted AS MATERIALIZED (
     SELECT requested.ordinal, o.relative_path, sum(o.payload_bytes) OVER(ORDER BY requested.ordinal) AS bytes
     FROM unnest($3::text[]) WITH ORDINALITY AS requested(path,ordinal)
     JOIN library_scan_observations o ON o.job_id=$1 AND o.epoch=$2 AND o.relative_path=requested.path
    )
    SELECT o.relative_path,o.content_hash,o.kind,o.title,o.metadata
    FROM admitted a JOIN library_scan_observations o ON o.job_id=$1 AND o.epoch=$2 AND o.relative_path=a.relative_path
    WHERE a.bytes<=$4 ORDER BY a.ordinal`,[input.jobId,input.epoch,candidates,maxBatchBytes]);
   if(!page.rows.length)throw new DurableScanError();
   for(const row of page.rows){
    signal?.throwIfAborted();
    if(row.relative_path!==paths[offset])throw new DurableScanError();
    offset++;
    yield {relativePath:row.relative_path,contentHash:row.content_hash,kind:row.kind,title:row.title,metadata:row.metadata};
   }
  }
 }
 /** Bound each read by row count and recorded encoded payload; reconciliation
  * cannot commit until the complete ordered digest has independently matched. */
 private async *streamProven(client:PoolClient,input:Lease,proof:OrderedInventoryProof,signal?:AbortSignal):AsyncGenerator<ObservedSource>{
  const digest=orderedInventoryDigest();
  while(digest.count<proof.count){
   signal?.throwIfAborted();
   const page=await client.query<{relative_path:string;content_hash:string;kind:ObservedSource['kind'];title:string;metadata:JsonValue;parser_version:string;identity:ScanFileIdentity;traversal_ordinal:number}>(`
     WITH candidates AS MATERIALIZED (
       SELECT relative_path,content_hash,kind,title,metadata,parser_version,identity,traversal_ordinal,payload_bytes
       FROM library_scan_observations
       WHERE job_id=$1 AND epoch=$2 AND traversal_ordinal>$3
       ORDER BY traversal_ordinal LIMIT $4
     ), admitted AS (
       SELECT *,sum(payload_bytes) OVER(ORDER BY traversal_ordinal) AS bytes FROM candidates
     )
     SELECT relative_path,content_hash,kind,title,metadata,parser_version,identity,traversal_ordinal
     FROM admitted WHERE bytes<=$5 ORDER BY traversal_ordinal`,[input.jobId,input.epoch,digest.count,maxBatch,maxBatchBytes]);
   if(!page.rows.length)throw new DurableScanError();
   for(const row of page.rows){
    signal?.throwIfAborted();
    if(row.traversal_ordinal!==digest.count+1||digest.count>=proof.count)throw new DurableScanError();
    const source={relativePath:row.relative_path,contentHash:row.content_hash,kind:row.kind,title:row.title,metadata:row.metadata};
    digest.append({...source,parserVersion:row.parser_version,identity:row.identity});
    yield source;
   }
  }
  if(digest.finish().digest!==proof.digest)throw new DurableScanError();
 }
 private async sealProof(input:Lease,rootId:string,proof:OrderedInventoryProof):Promise<void>{
  if(!this.roots.includes(rootId)||!Number.isSafeInteger(proof.count)||proof.count<0||proof.count>maxRows||!digest.test(proof.digest))throw new DurableScanError();
  await this.tx(async client=>{
   const args=[input.jobId,input.actorId,input.workerId,input.epoch,rootId];
   const where="id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4 AND root_id=$5 AND status='running' AND NOT inventory_sealed AND lease_expires_at>clock_timestamp()";
   const job=await client.query(`SELECT id FROM library_scan_jobs WHERE ${where} FOR UPDATE`,args);
   if(job.rowCount!==1)throw new DurableScanError();
   const total=(await client.query<{n:number}>('SELECT count(*)::integer AS n FROM library_scan_observations WHERE job_id=$1 AND epoch=$2',[input.jobId,input.epoch])).rows[0]!;
   if(total.n!==proof.count)throw new DurableScanError();
   const sealed=await client.query(`UPDATE library_scan_jobs SET inventory_sealed=true,updated_at=clock_timestamp() WHERE ${where}`,args);
   if(sealed.rowCount!==1)throw new DurableScanError();
  });
 }
 /** Internal orchestration only: admission is held from inventory until commit.
  * The caller must pass the scanner's complete traversal output to finish. */
 async runInventory<T,R>(input:Lease,rootId:string,parserVersion:string,admission:MediaAdmission,scan:(finish:(entries:ObservedSource[]|OrderedInventoryProof,publish:(client:PoolClient,staged?:AsyncIterable<ObservedSource>)=>Promise<R>)=>Promise<R>)=>Promise<T>,options:{signal?:AbortSignal;onConnectionLost?:(error:Error)=>void;beforeSeal?:()=>Promise<void>;streamStaged?:boolean}={}):Promise<T>{
  this.validLease(input);
  const prepared:{result?:{value:T}}={};
  try {
   return await admission.run(async client=>{
    await assertNoPendingPublication(client,rootId);
    let called=false,finished=false;
    const result=await scan(async(entries,publish)=>{
     if(called)throw new DurableScanError();called=true;
     await options.beforeSeal?.();options.signal?.throwIfAborted();
     if(Array.isArray(entries))await this.sealMatching(input,rootId,parserVersion,entries);
     else await this.sealProof(input,rootId,entries);
     options.signal?.throwIfAborted();
     const value=await this.prepareFinalization(input,client,async transaction=>{
      if(!Array.isArray(entries)){
       let verified=false;
       const rows=this.streamProven(transaction,input,entries,options.signal);
       async function* checked(){yield* rows;verified=true;}
       const stream=checked();
       try{
        const output=await publish(transaction,stream);
        if(!verified)throw new DurableScanError();
        return output;
       }finally{await stream.return(undefined);}
      }
      if(!options.streamStaged)return publish(transaction);
      const paths=entries.map(entry=>entry.relativePath);
      // Once sealed, PostgreSQL owns the verified metadata. Keep only the
      // ordered path keys and the currently read page during reconciliation.
      entries.length=0;
      const rows=this.streamSealed(transaction,input,paths,options.signal);
      let yielded=0;
      async function* counted(){for await(const entry of rows){yielded++;yield entry;}}
      const stream=counted();
      try{
       const output=await publish(transaction,stream);
       if(yielded!==paths.length)throw new DurableScanError();
       return output;
      }finally{await stream.return(undefined);}
     },rootId);
     finished=true;return value;
    });
    if(!finished)throw new DurableScanError();
    prepared.result={value:result};
    return result;
   },{signal:options.signal,onConnectionLost:options.onConnectionLost,durablePublication:true});
  } catch(error) {
   // A lost COMMIT acknowledgement is ambiguous. Only the completed row
   // from this owner, root, worker and epoch can prove the atomic publish.
   // Never retry reconciliation to learn whether it committed.
   if(prepared.result){
    const persisted=await this.get(input.jobId,input.actorId).catch(()=>null);
    if(persisted?.status==='completed'&&persisted.completedAt&&persisted.rootId===rootId&&
       persisted.workerId===input.workerId&&persisted.epoch===input.epoch)return prepared.result.value;
   }
   throw error;
  }
 }
 async page(input:{jobId:string;actorId:string;epoch:number;limit:number;afterPath?:string}):Promise<{items:StagedObservation[];nextCursor:string|null}>{
  if(!input||!id(input.jobId)||!id(input.actorId)||!epoch(input.epoch)||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>100||input.afterPath!==undefined&&!validPath(input.afterPath))throw new DurableScanError();
  const job=await this.get(input.jobId,input.actorId);if(!job||input.epoch>job.epoch)throw new DurableScanError();
  const result=await this.database.query<{relative_path:string;content_hash:string;kind:'track'|'audiobook';title:string;metadata:JsonValue;parser_version:string;identity:ScanFileIdentity}>(`SELECT o.relative_path,o.content_hash,o.kind,o.title,o.metadata,o.parser_version,o.identity
    FROM library_scan_observations o JOIN library_scan_jobs j ON j.id=o.job_id
    WHERE o.job_id=$1 AND j.actor_profile_id=$2 AND j.root_id=ANY($3::text[]) AND o.epoch=$4 AND ($5::text IS NULL OR o.relative_path>$5::text COLLATE "C")
    ORDER BY o.relative_path COLLATE "C" LIMIT $6`,[input.jobId,input.actorId,this.roots,input.epoch,input.afterPath??null,input.limit+1]);
  const selected=result.rows.slice(0,input.limit);
  return {items:selected.map(row=>({relativePath:row.relative_path,contentHash:row.content_hash,kind:row.kind,title:row.title,metadata:row.metadata,parserVersion:row.parser_version,identity:row.identity})),nextCursor:result.rows.length>input.limit?selected.at(-1)!.relative_path:null};
 }
 /** Select only a committed job owned by the current admin in this root.
  * One prior generation per admission avoids sweeping unrelated history. */
 async completedPruneCandidate(rootId:string,actorId:string):Promise<Lease|null>{
  if(!this.roots.includes(rootId)||!id(actorId))throw new DurableScanError();
  const row=(await this.database.query<{id:string;worker_id:string;epoch:string}>(`
   SELECT j.id,j.worker_id,j.epoch FROM library_scan_jobs j
   JOIN profiles p ON p.id=j.actor_profile_id AND p.role='admin'
   WHERE j.root_id=$1 AND j.actor_profile_id=$2 AND j.status='completed'
     AND j.inventory_sealed AND j.staged_rows>0
   ORDER BY j.updated_at,j.id LIMIT 1`,[rootId,actorId])).rows[0];
  return row?{jobId:row.id,actorId,workerId:row.worker_id,epoch:Number(row.epoch)}:null;
 }
 /** Retain current and immediately previous observations only. This internal
  * page is fenced to the still-running, unsealed lease and its admin/root.
  * It never removes issue summaries, seals, receipts or catalog rows. */
 async pruneSupersededObservationBatch(input:Lease):Promise<{removedRows:number;remaining:boolean}>{
  this.validLease(input);
  return this.tx(async client=>{
   await client.query("SET LOCAL lock_timeout = '250ms'");
   await client.query("SET LOCAL statement_timeout = '1000ms'");
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[input.actorId]);
   if(!actor.rowCount)throw new DurableScanError();
   const budget=await client.query('SELECT singleton FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE');
   if(!budget.rowCount)throw new DurableScanError();
   const key=[input.jobId,input.actorId,input.workerId,input.epoch,this.roots];
   const job=(await client.query<{staged_rows:number;staged_bytes:string}>(`
    SELECT staged_rows,staged_bytes FROM library_scan_jobs
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4
      AND root_id=ANY($5::text[]) AND status='running' AND NOT inventory_sealed
      AND lease_expires_at>clock_timestamp() FOR UPDATE`,key)).rows[0];
   if(!job)throw new DurableScanError();
   const deleted=(await client.query<{removed:number;bytes:string}>(`
    WITH page AS MATERIALIZED (
     SELECT job_id,epoch,relative_path FROM library_scan_observations
     WHERE job_id=$1 AND epoch<$2::bigint-1
     ORDER BY epoch,relative_path LIMIT $3 FOR UPDATE
    ), removed AS (
     DELETE FROM library_scan_observations
     WHERE (job_id,epoch,relative_path) IN (SELECT job_id,epoch,relative_path FROM page) RETURNING payload_bytes
    )
    SELECT count(*)::int AS removed,COALESCE(sum(payload_bytes),0)::bigint AS bytes FROM removed`,
    [input.jobId,input.epoch,cleanupBatchSize])).rows[0]!;
   if(deleted.removed>job.staged_rows||BigInt(deleted.bytes)>BigInt(job.staged_bytes))throw new DurableScanError();
   // Recheck wall-clock expiry after deletion; rollback the whole page on loss.
   const updated=await client.query(`UPDATE library_scan_jobs
    SET staged_rows=staged_rows-$6,staged_bytes=staged_bytes-$7
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4
      AND root_id=ANY($5::text[]) AND status='running' AND NOT inventory_sealed
      AND lease_expires_at>clock_timestamp()`,[...key,deleted.removed,deleted.bytes]);
   if(updated.rowCount!==1)throw new DurableScanError();
   if(deleted.removed)await client.query('UPDATE library_scan_staging_budget SET rows=rows-$1,payload_bytes=payload_bytes-$2 WHERE singleton=true',[deleted.removed,deleted.bytes]);
   const remaining=(await client.query<{remaining:boolean}>(
    'SELECT EXISTS(SELECT 1 FROM library_scan_observations WHERE job_id=$1 AND epoch<$2::bigint-1) AS remaining',
    [input.jobId,input.epoch])).rows[0]!.remaining;
   return {removedRows:deleted.removed,remaining};
  }).catch((error:unknown)=>{
   if(error&&typeof error==='object'&&'code' in error&&(error.code==='55P03'||error.code==='57014'))throw new DurableScanError();
   throw error;
  });
 }
 /** Optional, internal post-commit retention primitive. An exact completed
  * lease fences cleanup; it is never inferred from a timeout or abandoned job.
  * Keep the receipt and issue summary; remove only one page of private rows. */
 async pruneCompletedObservationBatch(input:Lease):Promise<{removed:number;remaining:number}>{
  this.validLease(input);
  return this.tx(async client=>{
   // Bound individual lock waits only for this optional page. Match the
   // profile → budget → job order used by scan creation and profile deletion.
   await client.query("SET LOCAL lock_timeout = '250ms'");
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[input.actorId]);
   if(!actor.rowCount)throw new DurableScanError();
   const budget=await client.query('SELECT singleton FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE');
   if(!budget.rowCount)throw new DurableScanError();
   const key=[input.jobId,input.actorId,input.workerId,input.epoch,this.roots];
   const job=await client.query<{staged_rows:number;staged_bytes:string;completed_verified_files:number|null}>(`
    SELECT staged_rows,staged_bytes,completed_verified_files FROM library_scan_jobs
    WHERE id=$1 AND actor_profile_id=$2 AND worker_id=$3 AND epoch=$4
      AND root_id=ANY($5::text[]) AND status='completed' AND inventory_sealed FOR UPDATE`,key);
   const counts=job.rows[0];if(!counts)throw new DurableScanError();
   // Pre-046 receipts used live observation counts. Capture that exact count
   // before the first delete, even if the completed generation had zero files.
   if(counts.completed_verified_files===null){
    await client.query(`UPDATE library_scan_jobs j SET completed_verified_files=(
      SELECT count(*)::int FROM library_scan_observations o WHERE o.job_id=j.id AND o.epoch=j.epoch)
      WHERE j.id=$1`,[input.jobId]);
   }
   const deleted=(await client.query<{removed:number;bytes:string}>(`
     WITH page AS MATERIALIZED (
       SELECT job_id,epoch,relative_path FROM library_scan_observations WHERE job_id=$1
       ORDER BY epoch,relative_path LIMIT $2 FOR UPDATE
     ), removed AS (
       DELETE FROM library_scan_observations
       WHERE (job_id,epoch,relative_path) IN (SELECT job_id,epoch,relative_path FROM page) RETURNING payload_bytes
     )
     SELECT count(*)::int AS removed,COALESCE(sum(payload_bytes),0)::bigint AS bytes FROM removed`,
    [input.jobId,cleanupBatchSize])).rows[0]!;
   const remaining=counts.staged_rows-deleted.removed;
   const remainingBytes=BigInt(counts.staged_bytes)-BigInt(deleted.bytes);
   if(remaining<0||remainingBytes<0n||(remaining===0)!==(remainingBytes===0n)||(!deleted.removed&&remaining>0))throw new DurableScanError();
   if(deleted.removed){
    await client.query('UPDATE library_scan_jobs SET staged_rows=staged_rows-$2,staged_bytes=staged_bytes-$3 WHERE id=$1',
      [input.jobId,deleted.removed,deleted.bytes]);
    await client.query('UPDATE library_scan_staging_budget SET rows=rows-$1,payload_bytes=payload_bytes-$2 WHERE singleton=true',
      [deleted.removed,deleted.bytes]);
   }
   return {removed:deleted.removed,remaining};
  }).catch((error:unknown)=>{
   if(error&&typeof error==='object'&&'code' in error&&error.code==='55P03')throw new DurableScanError();
   throw error;
  });
 }
 /** Only interrupted or completed staging can be discarded; never deletes media. */
 async discard(jobId:string,actorId:string):Promise<void>{
  if(!id(jobId)||!id(actorId))throw new DurableScanError();
  await this.tx(async client=>{
   const budget=await client.query('SELECT singleton FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE');if(!budget.rowCount)throw new DurableScanError();
   const job=(await client.query<Row>("SELECT * FROM library_scan_jobs WHERE id=$1 AND actor_profile_id=$2 AND root_id=ANY($3::text[]) AND status IN ('interrupted','completed') FOR UPDATE",[jobId,actorId,this.roots])).rows[0];
   if(!job)throw new DurableScanError();
   await client.query('DELETE FROM library_scan_jobs WHERE id=$1',[jobId]);
   await client.query('UPDATE library_scan_staging_budget SET jobs=jobs-1,rows=rows-$1,payload_bytes=payload_bytes-$2 WHERE singleton=true',[job.staged_rows,job.staged_bytes]);
  });
 }
 /** Reveal only an opaque generation token, never owner or source paths. */
 async inspectBlocker(rootId:string,adminId:string):Promise<{jobId:string;epoch:number;clearable:boolean}|null>{
  if(!this.roots.includes(rootId)||!id(adminId))throw new DurableScanError();
  return this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[adminId]);if(!actor.rowCount)throw new DurableScanError();
   const result=await client.query<{id:string;epoch:string;clearable:boolean}>(`SELECT id,epoch::text,(status='interrupted' OR (status='running' AND lease_expires_at<=clock_timestamp())) AS clearable FROM library_scan_jobs WHERE root_id=$1 AND status IN ('running','interrupted')`,[rootId]);
   if(result.rows.length>1)throw new DurableScanError();const row=result.rows[0];if(!row)return null;
   const generation=Number(row.epoch);if(!epoch(generation))throw new DurableScanError();return {jobId:row.id,epoch:generation,clearable:row.clearable};
  });
 }
 /** An administrator may explicitly free only the inspected interrupted or
  * expired generation. No owner, path, or observation is returned. */
 async discardAbandoned(rootId:string,adminId:string,jobId:string,generation:number):Promise<{discarded:true}>{
  if(!this.roots.includes(rootId)||!id(adminId)||!id(jobId)||!epoch(generation))throw new DurableScanError();
  return this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[adminId]);if(!actor.rowCount)throw new DurableScanError();
   const budget=await client.query('SELECT singleton FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE');if(!budget.rowCount)throw new DurableScanError();
   await client.query(`UPDATE library_scan_jobs SET status='interrupted',failure_code='worker_lost',worker_id=NULL,lease_expires_at=NULL,inventory_sealed=false,updated_at=clock_timestamp()
     WHERE root_id=$1 AND id=$2 AND epoch=$3 AND status='running' AND lease_expires_at<=clock_timestamp()`,[rootId,jobId,generation]);
   const job=(await client.query<Row>("SELECT * FROM library_scan_jobs WHERE root_id=$1 AND id=$2 AND epoch=$3 AND status='interrupted' FOR UPDATE",[rootId,jobId,generation])).rows[0];if(!job)throw new DurableScanError();
   await client.query('DELETE FROM library_scan_jobs WHERE id=$1',[job.id]);
   await client.query('UPDATE library_scan_staging_budget SET jobs=jobs-1,rows=rows-$1,payload_bytes=payload_bytes-$2 WHERE singleton=true',[job.staged_rows,job.staged_bytes]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id) VALUES($1,$2,'library.scan.abandoned.discarded','scan_job',$3)",[randomUUID(),adminId,job.id]);
   return {discarded:true};
  });
 }
}
