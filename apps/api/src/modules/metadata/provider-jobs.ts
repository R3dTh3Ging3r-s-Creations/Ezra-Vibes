import {createHash,randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {MetadataCandidateQueue,validCandidate} from './provider-queue.js';
import {parseAcoustId,parseMusicBrainzResults,parseMusicBrainzRecording,parseMusicBrainzReleaseFact,validRecordingReleaseFact,type MetadataCandidate,type RecordingReleaseFact,type FingerprintEvidence} from './provider-adapters.js';
import {ProviderJobError,providerUuid,persistProviderEvidence,reviewRecordingYearEvidence,type CandidateEvidence} from './provider-evidence.js';
import {requireActiveProviderSource,type ProviderSourceBinding,type createProviderSourceAccess} from './provider-source.js';
import type {createProviderTransport} from './provider-transport.js';
import type {createFingerprintRunner} from './fingerprint-runner.js';
type Input={source:ProviderSourceBinding;method:'metadata'|'fingerprint';requestId:string};
type Status='pending'|'running'|'complete'|'no-match'|'unavailable'|'cancelled';
type Job={id:string;request_id:string;media_item_id:string;source_file_id:string;content_hash:string;operation:Input['method'];request_digest:string;status:Status;attempts:number};
const exact=(value:object,keys:string[])=>Object.keys(value).sort().join(',')===keys.sort().join(',');
export function validProviderLookup(value:unknown):value is Input{
 if(!value||typeof value!=='object'||Array.isArray(value)||!exact(value,['source','method','requestId'])||!('source' in value)||!('method' in value)||!('requestId' in value))return false;
 const s=value.source;return !!s&&typeof s==='object'&&!Array.isArray(s)&&exact(s,['mediaId','sourceId','contentHash'])&&'mediaId' in s&&typeof s.mediaId==='string'&&providerUuid.test(s.mediaId)&&'sourceId' in s&&typeof s.sourceId==='string'&&providerUuid.test(s.sourceId)&&'contentHash' in s&&typeof s.contentHash==='string'&&/^[0-9a-f]{64}$/.test(s.contentHash)&&(value.method==='metadata'||value.method==='fingerprint')&&typeof value.requestId==='string'&&providerUuid.test(value.requestId);
}
type StepResult={kind:'candidates';candidates:MetadataCandidate[]}|{kind:'releases';facts:RecordingReleaseFact[]}|{kind:'identification';matches:FingerprintEvidence[]};
function validStep(value:unknown):value is StepResult{
 if(!value||typeof value!=='object'||!('kind' in value))return false;
 if(value.kind==='candidates')return 'candidates' in value&&Array.isArray(value.candidates)&&value.candidates.length<=10&&value.candidates.every(validCandidate);
 if(value.kind==='identification')return 'matches' in value&&Array.isArray(value.matches)&&value.matches.length<=10&&value.matches.every(match=>match&&typeof match==='object'&&match.provider==='acoustid'&&typeof match.recordingId==='string'&&providerUuid.test(match.recordingId)&&typeof match.score==='number'&&Number.isFinite(match.score)&&match.score>=0&&match.score<=1&&match.requiresReview===true);
 if(value.kind==='releases')return 'facts' in value&&Array.isArray(value.facts)&&value.facts.length<=10&&value.facts.every(validRecordingReleaseFact);
 return false;
}
const publicJob=(j:Job)=>({jobId:j.id,status:j.status==='running'?'pending' as const:j.status,attempts:j.attempts});
/** No constructor/startup work. One explicit track, at most 21 transport calls
 * per durable attempt: 1 search/identify + 10 recordings + 10 releases total.
 * Transport allows <=3 wire attempts/call; <=3 explicit durable attempts means
 * <=63 lifetime wire attempts across all durable attempts. No final-error auto retry or audio retention. */
export class ProviderJobs{
 private readonly queue:MetadataCandidateQueue;
 constructor(private readonly options:{db:Pool;ingester:Pool;sourceAccess:ReturnType<typeof createProviderSourceAccess>;transport:Pick<ReturnType<typeof createProviderTransport>,'requestProvider'>;fingerprinter?:Pick<ReturnType<typeof createFingerprintRunner>,'fingerprintSource'>}){
  this.queue=new MetadataCandidateQueue(options.ingester,{sourceDatabase:options.db});
 }
 review(actor:string,input:Parameters<typeof reviewRecordingYearEvidence>[2]){return reviewRecordingYearEvidence(this.options.db,actor,input);}
 get fingerprintAvailable(){return !!this.options.fingerprinter;}
 private async admin(actor:string){if(!providerUuid.test(actor)||!(await this.options.db.query("SELECT id FROM profiles WHERE id=$1 AND role='admin'",[actor])).rowCount)throw new ProviderJobError('forbidden');}
 async get(actor:string,id:string){await this.admin(actor);if(!providerUuid.test(id))throw new ProviderJobError('invalid');const job=(await this.options.ingester.query<Job>('SELECT * FROM metadata_provider_jobs WHERE id=$1',[id])).rows[0];if(!job)throw new ProviderJobError('unavailable');return publicJob(job);}
 async sources(actor:string){await this.admin(actor);return {items:(await this.options.db.query<{mediaId:string;sourceId:string;contentHash:string;title:string;artist:string}>(`SELECT m.id AS "mediaId",s.id AS "sourceId",m.content_sha256 AS "contentHash",left(t.title,256) AS title,left(t.metadata->>'artist',512) AS artist
  FROM media_items m JOIN source_files s ON s.media_item_id=m.id AND s.present AND s.content_hash=m.content_sha256
  JOIN source_metadata_snapshots t ON t.source_file_id=s.id AND t.content_hash=m.content_sha256 AND t.kind='track' AND NOT t.metadata_truncated
  WHERE m.kind='track' AND m.availability='ready' AND length(t.metadata->>'artist') BETWEEN 1 AND 512 ORDER BY m.id,s.id LIMIT 20`)).rows};}
 async lookup(actor:string,input:Input,signal:AbortSignal){
  await this.admin(actor);if(!validProviderLookup(input))throw new ProviderJobError('invalid');if(signal.aborted)throw new ProviderJobError('unavailable');
  const source={mediaId:input.source.mediaId.toLowerCase(),sourceId:input.source.sourceId.toLowerCase(),contentHash:input.source.contentHash};
  const digest=createHash('sha256').update(JSON.stringify([source.mediaId,source.sourceId,source.contentHash,input.method])).digest('hex');
  await this.options.ingester.query(`INSERT INTO metadata_provider_jobs(id,request_id,media_item_id,source_file_id,content_hash,provider,operation,request_digest,status)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending') ON CONFLICT(request_id) DO NOTHING`,[randomUUID(),input.requestId,source.mediaId,source.sourceId,source.contentHash,input.method==='metadata'?'musicbrainz':'acoustid',input.method,digest]);
  const job=(await this.options.ingester.query<Job>('SELECT * FROM metadata_provider_jobs WHERE request_id=$1',[input.requestId])).rows[0];
  if(!job||job.request_digest!==digest)throw new ProviderJobError('conflict');
  if(['complete','no-match','cancelled'].includes(job.status))return publicJob(job);
  return this.run(job,signal,true);
 }
 /** Explicit trusted worker drain. Expired claims resume within the same budget;
  * completed/uncertain broker digests can fail closed instead of repeating. */
 async resume(signal:AbortSignal){const jobs=(await this.options.ingester.query<Job>("SELECT * FROM metadata_provider_jobs WHERE status='pending' OR status='running' AND running_until<clock_timestamp() ORDER BY created_at LIMIT 10")).rows;for(const job of jobs){if(signal.aborted)break;await this.run(job,signal,false);}}
 private async run(job:Job,signal:AbortSignal,explicit:boolean){
  await this.options.ingester.query("UPDATE metadata_provider_jobs SET status='unavailable',run_token=NULL,running_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND status='running' AND attempts>=3 AND running_until<clock_timestamp()",[job.id]);
  const token=randomUUID(),claimed=(await this.options.ingester.query<Job>(`UPDATE metadata_provider_jobs SET status='running',attempts=attempts+1,run_token=$2,running_until=clock_timestamp()+interval '100 seconds',updated_at=clock_timestamp()
   WHERE id=$1 AND attempts<3 AND (status='pending' OR status='running' AND running_until<clock_timestamp() OR ($3 AND status='unavailable')) RETURNING *`,[job.id,token,explicit])).rows[0];
  if(!claimed)return this.getJob(job.id);
  const source={mediaId:job.media_item_id,sourceId:job.source_file_id,contentHash:job.content_hash},active=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
  let status:Status='unavailable';
  try{await this.options.sourceAccess.withVerifiedProviderSource(source,active,async lease=>{
   const observed=(await this.options.db.query<{title:string;artist:string;duration:number|null}>(`SELECT t.title,t.metadata->>'artist' AS artist,(CASE WHEN jsonb_typeof(t.metadata->'duration')='number' THEN (t.metadata->>'duration')::numeric ELSE NULL END) AS duration
    FROM source_metadata_snapshots t WHERE t.source_file_id=$1 AND t.content_hash=$2 AND t.kind='track' AND NOT t.metadata_truncated`,[source.sourceId,source.contentHash])).rows[0];
   if(!observed||!observed.title||!observed.artist)throw new ProviderJobError('unavailable');
   const step=async(key:string,compute:(request:(request:Parameters<typeof this.options.transport.requestProvider>[0]['request'])=>Promise<Buffer>)=>Promise<StepResult>)=>{
    const existing=(await this.options.ingester.query<{status:string;result:unknown}>('SELECT status,result FROM metadata_provider_job_steps WHERE job_id=$1 AND step_key=$2',[job.id,key])).rows[0];
    if(existing?.status==='complete'){if(!validStep(existing.result))throw new ProviderJobError('unavailable');return existing.result;}
    if(existing?.status==='started')throw new ProviderJobError('unavailable'); // lost result is uncertain
    if(!(await this.options.ingester.query(`INSERT INTO metadata_provider_job_steps(job_id,step_key,status)
     SELECT $1,$2,'started' WHERE EXISTS(SELECT 1 FROM metadata_provider_job_steps WHERE job_id=$1 AND step_key=$2) OR (SELECT count(*) FROM metadata_provider_job_steps WHERE job_id=$1)<21
     ON CONFLICT(job_id,step_key) DO UPDATE SET status='started' WHERE metadata_provider_job_steps.status='failed' AND metadata_provider_job_steps.wire_attempts<3 RETURNING step_key`,[job.id,key])).rowCount)throw new ProviderJobError('unavailable');
    const operation=AbortSignal.any([active,AbortSignal.timeout(15000)]);
    let received=false;
    try{
     const result=await compute(async request=>{
      // Pin the canonical typed request before admission. A metadata/parser or
      // fingerprint change on retry must not create a fresh broker digest.
      const inputDigest=createHash('sha256').update(JSON.stringify(request)).digest('hex');
      if(!(await this.options.ingester.query('UPDATE metadata_provider_job_steps SET input_digest=COALESCE(input_digest,$3) WHERE job_id=$1 AND step_key=$2 AND (input_digest IS NULL OR input_digest=$3) RETURNING step_key',[job.id,key,inputDigest])).rowCount)throw new ProviderJobError('conflict');
      const bytes=await this.options.transport.requestProvider({request,signal:operation,beforeAttempt:async()=>{
      if(!(await this.options.ingester.query('UPDATE metadata_provider_job_steps SET wire_attempts=wire_attempts+1 WHERE job_id=$1 AND step_key=$2 AND wire_attempts<3 RETURNING step_key',[job.id,key])).rowCount)throw new ProviderJobError('unavailable');
     }});received=true;return bytes;});
     if(operation.aborted||!validStep(result))throw new ProviderJobError('unavailable');
     await this.options.ingester.query("UPDATE metadata_provider_job_steps SET status='complete',result=$3 WHERE job_id=$1 AND step_key=$2",[job.id,key,JSON.stringify(result)]);return result;
    }catch(error){if(!received)await this.options.ingester.query("UPDATE metadata_provider_job_steps SET status='failed' WHERE job_id=$1 AND step_key=$2",[job.id,key]);throw error;}
   };
   let candidates:MetadataCandidate[]=[];let ids:string[]=[];const identificationScores=new Map<string,number>();
   if(job.operation==='metadata'){
    const result=await step('search',async request=>({kind:'candidates',candidates:parseMusicBrainzResults(await request({kind:'musicbrainz-search',query:{title:observed.title,artist:observed.artist}})).slice(0,10)}));
    if(result.kind!=='candidates')throw new ProviderJobError('unavailable');candidates=result.candidates;
    ids=[...new Set(candidates.flatMap(c=>c.provider==='musicbrainz'?[c.recordingId]:[]))];
   }else{
    const result=await step('identify',async request=>{
     if(!this.options.fingerprinter)throw new ProviderJobError('unavailable');
     const fingerprint=await this.options.fingerprinter.fingerprintSource(lease,active);
     try{const matches=parseAcoustId(await request({kind:'acoustid-identify',...fingerprint})),unique=new Map<string,FingerprintEvidence>();for(const match of matches)if(unique.size<10&&!unique.has(match.recordingId))unique.set(match.recordingId,match);return {kind:'identification',matches:[...unique.values()]};}
     finally{fingerprint.fingerprint='';}
    });
    if(result.kind!=='identification')throw new ProviderJobError('unavailable');ids=result.matches.map(match=>match.recordingId);for(const match of result.matches)identificationScores.set(match.recordingId,match.score);
   }
   const recordings=new Map<string,MetadataCandidate[]>();
   for(const id of ids.slice(0,10)){
    const result=await step('recording:'+id,async request=>({kind:'candidates',candidates:parseMusicBrainzRecording(await request({kind:'musicbrainz-recording',id}),id)}));
    if(result.kind!=='candidates')throw new ProviderJobError('unavailable');recordings.set(id,result.candidates);
   }
   if(job.operation==='fingerprint')candidates=[...recordings.values()].flat().slice(0,10);
   candidates=candidates.flatMap(c=>c.provider==='musicbrainz'?recordings.get(c.recordingId)?.filter(v=>v.provider==='musicbrainz'&&v.releaseId===c.releaseId).slice(0,1)??[]:[]).slice(0,10);
   const releaseFacts:RecordingReleaseFact[]=[];
   const releaseIds=[...new Set(candidates.flatMap(c=>c.provider==='musicbrainz'&&c.releaseId?[c.releaseId]:[]))].slice(0,10);
   for(const id of releaseIds){
    const result=await step('release:'+id,async request=>{
     const bytes=await request({kind:'musicbrainz-release',id}),facts:RecordingReleaseFact[]=[];
     for(const recordingId of ids){const fact=parseMusicBrainzReleaseFact(bytes,{recordingId,releaseId:id});if(fact)facts.push(fact);}
     return {kind:'releases',facts};
    });if(result.kind!=='releases')throw new ProviderJobError('unavailable');releaseFacts.push(...result.facts);
   }
   const evidence:CandidateEvidence[]=candidates.map(candidate=>{
    const releases:RecordingReleaseFact[]=[];
    if(candidate.provider==='musicbrainz')for(const fact of releaseFacts)if(fact.recordingId===candidate.recordingId)releases.push(fact);
    const conflicts:string[]=[];if(candidate.title.toLowerCase()!==observed.title.toLowerCase())conflicts.push('title-differs');
    if(candidate.artist.toLowerCase()!==observed.artist.toLowerCase())conflicts.push('artist-differs');
    if(/\b(live|remix|mix|version)\b/i.test(candidate.title))conflicts.push('version-needs-review');
    const duration=Number(observed.duration);if(candidate.durationMs&&duration>0&&Math.abs(candidate.durationMs-duration*1000)>5000)conflicts.push('duration-differs');
    if(!releases.length)conflicts.push('release-membership-or-date-unknown');
    return {candidate,releases,...(candidate.provider==='musicbrainz'&&identificationScores.has(candidate.recordingId)?{identificationScore:identificationScores.get(candidate.recordingId)}:{}),matchReasons:[job.operation==='fingerprint'?'acoustid-linked-recording-not-certainty':'catalog-search','exact-recording-catalog'],conflicts};
   });
   requireActiveProviderSource(lease,this.options.db);
   if(!evidence.length){status='no-match';return;}
   await this.queue.enqueue(source.mediaId,source.contentHash,evidence.map(e=>e.candidate),{lease,persist:async(client,candidateId,candidate)=>{
    const e=evidence.find(e=>e.candidate===candidate);if(!e)throw new ProviderJobError('unavailable');
    if(!(await client.query("SELECT id FROM metadata_provider_jobs WHERE id=$1 AND run_token=$2 AND running_until>clock_timestamp() AND status='running' FOR SHARE",[job.id,token])).rowCount)throw new ProviderJobError('conflict');
    await persistProviderEvidence(client,{candidateId,jobId:job.id,source,requestDigest:job.request_digest,evidence:e});
   }});status='complete';
  });}catch{status=signal.aborted?'cancelled':'unavailable';}
  await this.options.ingester.query("UPDATE metadata_provider_jobs SET status=$3,run_token=NULL,running_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND run_token=$2",[job.id,token,status]);
  return this.getJob(job.id);
 }
 private async getJob(id:string){const j=(await this.options.ingester.query<Job>('SELECT * FROM metadata_provider_jobs WHERE id=$1',[id])).rows[0];if(!j)throw new ProviderJobError('unavailable');return publicJob(j);}
}
