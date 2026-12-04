import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {ProviderSourceBinding} from './provider-source.js';
export type RecordingYearEvidence={source:ProviderSourceBinding;recordingId:string|null;recordingYear:number|null;
 provenance:readonly {provider:'musicbrainz';releaseId:string;releaseYear:number}[];
 state:'verified'|'unknown'|'conflicting'|'withdrawn';revision:string};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Release={recordingId:string;releaseId:string;releaseYear:number;datePrecision:'year'|'month'|'day';verified:boolean;isCompilation:boolean};
function release(value:unknown):Release|null{
 if(!value||typeof value!=='object'||!('recordingId' in value)||typeof value.recordingId!=='string'||!uuid.test(value.recordingId)||
  !('releaseId' in value)||typeof value.releaseId!=='string'||!uuid.test(value.releaseId)||
  !('releaseYear' in value)||typeof value.releaseYear!=='number'||!Number.isInteger(value.releaseYear)||value.releaseYear<1||value.releaseYear>9999||
  !('datePrecision' in value)||(value.datePrecision!=='year'&&value.datePrecision!=='month'&&value.datePrecision!=='day')||
  !('verified' in value)||typeof value.verified!=='boolean'||!('isCompilation' in value)||typeof value.isCompilation!=='boolean')return null;
 return {recordingId:value.recordingId,releaseId:value.releaseId,releaseYear:value.releaseYear,datePrecision:value.datePrecision,verified:value.verified,isCompilation:value.isCompilation};
}
type EvidenceRow={candidate_id:string;source_file_id:string;media_item_id:string;content_hash:string;provider:unknown;recording_id:unknown;
 candidate_recording_id:unknown;candidate_status:unknown;source_version:string;snapshot_version:string;recording_identity_confirmed:unknown;recording_year_review_state:unknown;
 recording_year_revision:unknown;recording_releases:unknown};

/** Read-only consumer of the proposed Provider Task 3 contract documented in
 * recording-year-evidence.fixture.sql. That file is never installed here.
 * Activation requires the reviewed shared schema and joined acceptance first. */
export async function readRecordingYearEvidence(db:Pick<Pool,'query'>,mediaId:string):Promise<RecordingYearEvidence|null>{
 if(typeof mediaId!=='string'||!uuid.test(mediaId))return null;
 const sourceQuery=`
   SELECT s.id AS source_id,m.content_sha256 AS content_hash,m.xmin::text AS version,
    s.xmin::text AS source_version,t.xmin::text AS snapshot_version FROM media_items m
   JOIN source_files s ON s.media_item_id=m.id AND s.present AND s.content_hash=m.content_sha256
   JOIN source_metadata_snapshots t ON t.source_file_id=s.id AND t.content_hash=m.content_sha256 AND t.kind='track'
   WHERE m.id=$1 AND m.kind='track' AND m.availability='ready' ORDER BY s.id LIMIT 17`;
 type SourceRow={source_id:string;content_hash:string;version:string;source_version:string;snapshot_version:string};
 let sources:SourceRow[],rows:EvidenceRow[];
 try{
  // A single PostgreSQL statement supplies source membership and evidence from
  // one MVCC snapshot. A concurrent source change cannot filter a conflict out
  // of an earlier independently read source/version list.
  const snapshot=(await db.query<{sources:SourceRow[];evidence:EvidenceRow[]}>(`
   WITH current_sources AS MATERIALIZED (${sourceQuery}), current_evidence AS MATERIALIZED (
    SELECT e.candidate_id,e.source_file_id,e.media_item_id,e.content_hash,e.provider,e.recording_id,
     e.recording_identity_confirmed,e.recording_year_review_state,e.recording_releases,
     e.recording_year_revision::text AS recording_year_revision,s.source_version,s.snapshot_version,
     c.recording_id AS candidate_recording_id,c.status AS candidate_status
    FROM metadata_provider_evidence e JOIN metadata_provider_candidates c ON c.id=e.candidate_id
     AND c.media_item_id=e.media_item_id AND c.content_hash=e.content_hash AND c.provider=e.provider
    JOIN current_sources s ON s.source_id=e.source_file_id AND s.content_hash=e.content_hash
    WHERE e.media_item_id=$1 ORDER BY e.candidate_id LIMIT 21
   ) SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s.source_id),'[]'::jsonb) FROM current_sources s) AS sources,
    (SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.candidate_id),'[]'::jsonb) FROM current_evidence e) AS evidence`,[mediaId])).rows[0];
  sources=snapshot?.sources??[];rows=snapshot?.evidence??[];
 }catch{
  // An unavailable evidence prerequisite can still describe a current source,
  // but this fallback never returns a trusted year or combines evidence reads.
  try{sources=(await db.query<SourceRow>(sourceQuery,[mediaId])).rows;}catch{return null;}
  rows=[];
 }
 const first=sources[0];
 if(!first||!uuid.test(first.source_id)||!/^[0-9a-f]{64}$/.test(first.content_hash))return null;
 const revision=createHash('sha256').update(JSON.stringify([mediaId,sources,rows])).digest('hex');
 const source:ProviderSourceBinding={mediaId,sourceId:first.source_id,contentHash:first.content_hash};
 const unknown=(state:RecordingYearEvidence['state']='unknown'):RecordingYearEvidence=>({source,recordingId:null,recordingYear:null,provenance:[],state,revision});
 if(sources.length>16||rows.length>20)return unknown();
 const current=rows; // SQL already binds every evidence row to this source snapshot.
 if(!current.length)return unknown();
 if(current.some(row=>row.recording_year_review_state==='conflicting'))return unknown('conflicting');
 // A withdrawal or incomplete competing review cannot be silently replaced by
 // another row. Provider review must resolve it explicitly before trust returns.
 if(current.some(row=>row.recording_year_review_state==='withdrawn'))return unknown('withdrawn');
 if(current.some(row=>row.provider!=='musicbrainz'||row.candidate_status!=='accepted'||row.recording_identity_confirmed!==true||
  row.recording_year_review_state!=='verified'||typeof row.recording_id!=='string'||!uuid.test(row.recording_id)||
  row.candidate_recording_id!==row.recording_id||typeof row.recording_year_revision!=='string'||!/^[1-9][0-9]*$/.test(row.recording_year_revision)))return unknown();
 const recordingIds=new Set(current.map(row=>row.recording_id));
 if(recordingIds.size!==1)return unknown('conflicting');
 const recordingId=current[0]?.recording_id;
 if(typeof recordingId!=='string')return unknown();
 const facts:Release[]=[];
 for(const row of current){
  if(!Array.isArray(row.recording_releases)||row.recording_releases.length<1||row.recording_releases.length>10)return unknown();
  for(const value of row.recording_releases){const fact=release(value);if(!fact)return unknown();
   if(fact.recordingId!==recordingId)return unknown('conflicting');
   if(!fact.verified)return unknown();facts.push(fact);
  }
 }
 const relevant=facts.filter(fact=>!fact.isCompilation),byRelease=new Map<string,Release>();
 for(const fact of relevant){
  const existing=byRelease.get(fact.releaseId);if(existing&&existing.releaseYear!==fact.releaseYear)return unknown('conflicting');
  byRelease.set(fact.releaseId,fact);
 }
 if(!byRelease.size||byRelease.size>10)return unknown();
 const corroborated=[...byRelease.values()].sort((a,b)=>a.releaseYear-b.releaseYear||a.releaseId.localeCompare(b.releaseId));
 const selected=current[0];if(!selected)return unknown();
 return {source:{...source,sourceId:selected.source_file_id},recordingId,recordingYear:corroborated[0]?.releaseYear??null,
  provenance:corroborated.map(fact=>({provider:'musicbrainz',releaseId:fact.releaseId,releaseYear:fact.releaseYear})),state:'verified',revision};
}
