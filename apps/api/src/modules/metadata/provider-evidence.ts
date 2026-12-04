import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {validRecordingReleaseFact,type MetadataCandidate,type RecordingReleaseFact} from './provider-adapters.js';
import type {ProviderSourceBinding} from './provider-source.js';
import {providerTermsRevision} from './provider-policy.js';
export class ProviderJobError extends Error{constructor(readonly code:'invalid'|'conflict'|'forbidden'|'unavailable'){super('Provider review unavailable');}}
export const providerUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type CandidateEvidence={candidate:MetadataCandidate;releases:RecordingReleaseFact[];matchReasons:string[];conflicts:string[];identificationScore?:number};
export async function persistProviderEvidence(client:PoolClient,input:{candidateId:string;jobId:string;source:ProviderSourceBinding;requestDigest:string;evidence:CandidateEvidence}){
 const c=input.evidence.candidate;if(c.provider!=='musicbrainz')throw new ProviderJobError('invalid');
 const existing=(await client.query<{source_file_id:string;media_item_id:string;content_hash:string;recording_id:string}>('SELECT source_file_id,media_item_id,content_hash,recording_id FROM metadata_provider_evidence WHERE candidate_id=$1',[input.candidateId])).rows[0];
 if(existing){if(existing.source_file_id!==input.source.sourceId||existing.media_item_id!==input.source.mediaId||existing.content_hash!==input.source.contentHash||existing.recording_id!==c.recordingId)throw new ProviderJobError('conflict');return;}
 await client.query(`INSERT INTO metadata_provider_evidence(candidate_id,job_id,source_file_id,media_item_id,content_hash,provider,recording_id,
 request_digest,retrieved_at,match_reasons,conflicts,adapter_version,policy_version,recording_releases,identification_score)
 VALUES($1,$2,$3,$4,$5,'musicbrainz',$6,$7,clock_timestamp(),$8,$9,'musicbrainz-v1',$10,$11,$12)`,[
 input.candidateId,input.jobId,input.source.sourceId,input.source.mediaId,input.source.contentHash,c.recordingId,input.requestDigest,
 JSON.stringify(input.evidence.matchReasons),JSON.stringify(input.evidence.conflicts),providerTermsRevision,JSON.stringify(input.evidence.releases),input.evidence.identificationScore??null]);
}
/** Explicit identity/year review, independent of candidate acceptance and title
 * selection. Exact revision/source checks and audit commit together. */
export async function reviewRecordingYearEvidence(db:Pool,actor:string,input:{candidateId:string;evidenceRevision:string;decision:'confirm'|'withdraw'}):Promise<{revision:string}>{
 if(!providerUuid.test(actor)||!input||!providerUuid.test(input.candidateId)||typeof input.evidenceRevision!=='string'||!/^[1-9][0-9]{0,18}$/.test(input.evidenceRevision)||!['confirm','withdraw'].includes(input.decision))throw new ProviderJobError('invalid');
 const client=await db.connect();try{
  await client.query('BEGIN');
  if(!(await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor])).rowCount)throw new ProviderJobError('forbidden');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
  const row=(await client.query<{media_item_id:string;source_file_id:string;content_hash:string;recording_id:string;candidate_recording_id:string;status:string;revision:string;recording_releases:RecordingReleaseFact[]}>(`SELECT e.*,e.recording_year_revision::text AS revision,c.recording_id AS candidate_recording_id,c.status FROM metadata_provider_evidence e
   JOIN metadata_provider_candidates c ON c.id=e.candidate_id AND c.media_item_id=e.media_item_id AND c.content_hash=e.content_hash AND c.provider=e.provider WHERE e.candidate_id=$1 FOR UPDATE OF e,c`,[input.candidateId])).rows[0];
  if(!row||row.revision!==input.evidenceRevision)throw new ProviderJobError('conflict');
  if(input.decision==='confirm'){
   const byRelease=new Map<string,number>();let conflict=false;
   if(Array.isArray(row.recording_releases))for(const fact of row.recording_releases){if(!validRecordingReleaseFact(fact)){conflict=true;break;}const year=byRelease.get(fact.releaseId);if(year!==undefined&&year!==fact.releaseYear)conflict=true;byRelease.set(fact.releaseId,fact.releaseYear);}
   if(conflict||!Array.isArray(row.recording_releases)||!row.recording_releases.some(f=>f.isCompilation===false)||row.status!=='accepted'||row.recording_id!==row.candidate_recording_id||!row.recording_releases.length||row.recording_releases.some(f=>f.recordingId!==row.recording_id||f.verified!==true)||
    !(await client.query('SELECT metadata_provider_lock_source($1,$2,$3) AS valid',[row.media_item_id,row.source_file_id,row.content_hash])).rows[0]?.valid)throw new ProviderJobError('conflict');
  }
  const revision=(await client.query<{revision:string}>(`UPDATE metadata_provider_evidence SET recording_identity_confirmed=$2,
   recording_year_review_state=$3,recording_year_revision=recording_year_revision+1 WHERE candidate_id=$1 RETURNING recording_year_revision::text AS revision`,[input.candidateId,input.decision==='confirm',input.decision==='confirm'?'verified':'withdrawn'])).rows[0]!.revision;
  await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
   VALUES($1,$2,'metadata.recording-year.review','metadata_candidate',$3,$4)`,[randomUUID(),actor,input.candidateId,JSON.stringify({decision:input.decision,revision,mediaId:row.media_item_id,sourceId:row.source_file_id,contentHash:row.content_hash,recordingId:row.recording_id})]);
  await client.query('COMMIT');return {revision};
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
