import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {requireActiveProviderSource,type ProviderSourceLease} from './provider-source.js';
import type {MetadataCandidate} from './provider-adapters.js';

export class CandidateQueueError extends Error {constructor(readonly code:'invalid'|'unavailable'|'conflict'|'capacity'|'forbidden'|'disabled'='unavailable'){super('Metadata candidate unavailable');}}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i,hash=/^[a-f0-9]{64}$/;
const validText=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
export function validCandidate(value:unknown):value is MetadataCandidate{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const c=value as Record<string,unknown>,keys=Object.keys(c),common=['provider','title','artist','album','durationMs','requiresReview'];
 if(c.requiresReview!==true||!validText(c.title,256)||!validText(c.artist,512)||c.album!==undefined&&!validText(c.album,256)||c.durationMs!==undefined&&(typeof c.durationMs!=='number'||!Number.isSafeInteger(c.durationMs)||c.durationMs<1||c.durationMs>86400000))return false;
 if(c.provider==='musicbrainz')return keys.every(key=>[...common,'recordingId','releaseId'].includes(key))&&typeof c.recordingId==='string'&&uuid.test(c.recordingId)&&(c.releaseId===undefined||typeof c.releaseId==='string'&&uuid.test(c.releaseId));
 return c.provider==='apple'&&keys.every(key=>[...common,'trackId'].includes(key))&&typeof c.trackId==='string'&&/^[1-9][0-9]{0,15}$/.test(c.trackId)&&Number.isSafeInteger(Number(c.trackId));
}
type CandidateRow={id:string;media_item_id:string;content_hash:string;provider:'musicbrainz'|'apple';recording_id:string|null;release_id:string|null;apple_track_id:string|null;title:string;artist:string;album:string|null;duration_ms:number|null;status:'pending'|'accepted'|'rejected';revision:number;current_title:string};
function mapped(row:CandidateRow){return {id:row.id,mediaId:row.media_item_id,provider:row.provider,...(row.provider==='musicbrainz'?{recordingId:row.recording_id,...(row.release_id?{releaseId:row.release_id}:{})}:{trackId:row.apple_track_id}),title:row.title,artist:row.artist,...(row.album?{album:row.album}:{}),...(row.duration_ms?{durationMs:row.duration_ms}:{}),currentTitle:row.current_title,status:row.status,revision:row.revision};}

/** Private, review-only staging. Caller supplies already-parsed candidates;
 * no network, audio mutation or effective metadata update occurs here. */
export class MetadataCandidateQueue {
 constructor(private readonly db:Pool,private readonly options:{verifySource?:(source:{mediaId:string;sourceId:string;contentHash:string})=>Promise<boolean>;recordTitleProjectionReceipt?:true;sourceDatabase?:Pool}={}){}
 private async tx<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.db.connect();let broken:Error|undefined;const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const result=await work(client);if(broken)throw broken;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}
  finally{client.release(broken);client.off('error',onError);}
 }
 private async lockSource(client:PoolClient,mediaId:string,contentHash:string,forUpdate=false):Promise<string>{
  // Scanner reconciliation locks sources before media. Serialize with it
  // before acquiring either row, avoiding a source/media lock inversion.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
  const media=await client.query(`SELECT id FROM media_items WHERE id=$1 AND kind='track' AND availability='ready' AND content_sha256=$2 FOR ${forUpdate?'UPDATE':'SHARE'}`,[mediaId,contentHash]);if(!media.rowCount)throw new CandidateQueueError();
  const source=await client.query<{id:string}>("SELECT s.id FROM source_files s JOIN source_metadata_snapshots t ON t.source_file_id=s.id WHERE s.media_item_id=$1 AND s.present=true AND s.content_hash=$2 AND t.content_hash=$2 AND t.kind='track' LIMIT 1 FOR SHARE OF s,t",[mediaId,contentHash]);if(!source.rowCount)throw new CandidateQueueError();return source.rows[0]!.id;
 }
 async enqueue(mediaId:string,contentHash:string,candidates:readonly MetadataCandidate[],bound?:{lease:ProviderSourceLease;persist:(client:PoolClient,id:string,candidate:MetadataCandidate)=>Promise<void>}):Promise<string[]>{
  if(typeof mediaId!=='string'||!uuid.test(mediaId)||typeof contentHash!=='string'||!hash.test(contentHash)||!Array.isArray(candidates)||candidates.length<1||candidates.length>10||!candidates.every(validCandidate))throw new CandidateQueueError('invalid');
  return this.tx(async client=>{
   await client.query("SELECT pg_advisory_xact_lock(hashtext('metadata-candidate-cap'))");if(bound){const binding=requireActiveProviderSource(bound.lease,this.options.sourceDatabase??this.db);
    if(binding.mediaId!==mediaId||binding.contentHash!==contentHash||!(await client.query<{valid:boolean}>('SELECT metadata_provider_lock_source($1,$2,$3) AS valid',[mediaId,binding.sourceId,contentHash])).rows[0]?.valid)throw new CandidateQueueError('conflict');
   }else await this.lockSource(client,mediaId,contentHash);
   // The cap lock covers identity discovery and insertion. Exact duplicates,
   // including a replay after enqueue committed, consume no additional slots.
   const seen=new Set<string>();let newIdentities=0;
   for(const candidate of candidates){
    const recording=candidate.provider==='musicbrainz'?candidate.recordingId.toLowerCase():null,release=candidate.provider==='musicbrainz'?candidate.releaseId?.toLowerCase()??null:null,apple=candidate.provider==='apple'?candidate.trackId:null;
    const key=JSON.stringify([candidate.provider,recording,release,apple]);if(seen.has(key))continue;seen.add(key);
    if(!(await client.query(`SELECT id FROM metadata_provider_candidates WHERE media_item_id=$1 AND content_hash=$2 AND provider=$3 AND recording_id IS NOT DISTINCT FROM $4::uuid AND release_id IS NOT DISTINCT FROM $5::uuid AND apple_track_id IS NOT DISTINCT FROM $6`,[mediaId,contentHash,candidate.provider,recording,release,apple])).rowCount)newIdentities++;
   }
   const count=await client.query<{total:number;track:number}>('SELECT count(*)::int AS total,count(*) FILTER(WHERE media_item_id=$1)::int AS track FROM metadata_provider_candidates',[mediaId]);
   if(count.rows[0]!.total+newIdentities>5000||count.rows[0]!.track+newIdentities>20)throw new CandidateQueueError('capacity');
   const ids:string[]=[];
   for(const candidate of candidates){
    const id=randomUUID(),result=await client.query<{id:string}>(`INSERT INTO metadata_provider_candidates(id,media_item_id,content_hash,provider,recording_id,release_id,apple_track_id,title,artist,album,duration_ms)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,[id,mediaId,contentHash,candidate.provider,candidate.provider==='musicbrainz'?candidate.recordingId:null,candidate.provider==='musicbrainz'?candidate.releaseId??null:null,candidate.provider==='apple'?candidate.trackId:null,candidate.title,candidate.artist,candidate.album??null,candidate.durationMs??null]);
    if(result.rows[0]){if(bound)await bound.persist(client,result.rows[0].id,candidate);ids.push(result.rows[0].id);}
    else if(bound){
     const existing=(await client.query<{id:string;title:string;artist:string;album:string|null;duration_ms:number|null}>(`SELECT id,title,artist,album,duration_ms FROM metadata_provider_candidates WHERE media_item_id=$1 AND content_hash=$2 AND provider=$3 AND recording_id IS NOT DISTINCT FROM $4::uuid AND release_id IS NOT DISTINCT FROM $5::uuid AND apple_track_id IS NOT DISTINCT FROM $6`,[mediaId,contentHash,candidate.provider,candidate.provider==='musicbrainz'?candidate.recordingId:null,candidate.provider==='musicbrainz'?candidate.releaseId??null:null,candidate.provider==='apple'?candidate.trackId:null])).rows[0];
     if(!existing||existing.title!==candidate.title||existing.artist!==candidate.artist||existing.album!==(candidate.album??null)||existing.duration_ms!==(candidate.durationMs??null))throw new CandidateQueueError('conflict');await bound.persist(client,existing.id,candidate);ids.push(existing.id);
    }
   }
   if(bound)requireActiveProviderSource(bound.lease,this.options.sourceDatabase??this.db);
   return ids;
  });
 }
 async list(input:{limit:number;cursor?:string}){
  if(!input||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>100||input.cursor!==undefined&&(typeof input.cursor!=='string'||!uuid.test(input.cursor)))throw new CandidateQueueError('invalid');
  const result=await this.db.query<CandidateRow>(`SELECT c.*,m.effective_music_title AS current_title FROM metadata_provider_candidates c JOIN media_items m ON m.id=c.media_item_id WHERE ($1::uuid IS NULL OR c.id>$1::uuid) ORDER BY c.id LIMIT $2`,[input.cursor??null,input.limit+1]);
  const items=result.rows.slice(0,input.limit).map(mapped);
  type Evidence={observed_title:string|null;observed_artist:string|null;observed_duration:string|null;identification_score:number|null;candidate_id:string;source_file_id:string;content_hash:string;retrieved_at:string;match_reasons:string[];conflicts:string[];recording_year_revision:string;recording_year_review_state:string;recording_releases:unknown[]};
  let evidence:Evidence[]=[];
  try{evidence=(await this.db.query<Evidence>(`SELECT e.identification_score,e.candidate_id,e.source_file_id,e.content_hash,e.retrieved_at,e.match_reasons,e.conflicts,e.recording_year_revision::text,e.recording_year_review_state,e.recording_releases,left(t.title,256) AS observed_title,left(t.metadata->>'artist',512) AS observed_artist,CASE WHEN jsonb_typeof(t.metadata->'duration')='number' THEN t.metadata->>'duration' ELSE NULL END AS observed_duration FROM metadata_provider_evidence e LEFT JOIN source_metadata_snapshots t ON t.source_file_id=e.source_file_id AND t.content_hash=e.content_hash AND t.kind='track' WHERE e.candidate_id=ANY($1::uuid[])`,[items.map(item=>item.id)])).rows;}
  catch(error){if(!error||typeof error!=='object'||!('code' in error)||error.code!=='42P01')throw error;}
  const reviewed=items.map(item=>{const e=evidence.find(e=>e.candidate_id===item.id);return {...item,...(e?{source:{mediaId:item.mediaId,sourceId:e.source_file_id,contentHash:e.content_hash},evidence:{observed:{title:e.observed_title,artist:e.observed_artist,durationSeconds:e.observed_duration===null?null:Number(e.observed_duration)},identificationScore:e.identification_score,retrievedAt:e.retrieved_at,matchReasons:e.match_reasons,conflicts:e.conflicts,yearRevision:e.recording_year_revision,yearState:e.recording_year_review_state,releases:e.recording_releases}}:{})};});return {items:reviewed,nextCursor:result.rows.length>input.limit?items.at(-1)!.id:null,applyAvailable:!!this.options.verifySource};
 }
 async decide(actor:string,id:string,revision:number,status:'accepted'|'rejected'):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof id!=='string'||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1||!['accepted','rejected'].includes(status))throw new CandidateQueueError('invalid');
  await this.tx(async client=>{
   const profile=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);if(!profile.rowCount)throw new CandidateQueueError('forbidden');
   let prior:{media_item_id:string;content_hash:string}|undefined;
   if(status==='accepted'){
    prior=(await client.query<{media_item_id:string;content_hash:string}>('SELECT media_item_id,content_hash FROM metadata_provider_candidates WHERE id=$1',[id])).rows[0];
    if(!prior)throw new CandidateQueueError('conflict');
    await this.lockSource(client,prior.media_item_id,prior.content_hash);
   }
   const row=(await client.query<CandidateRow>('SELECT * FROM metadata_provider_candidates WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!row||row.status!=='pending'||row.revision!==revision||prior&&(row.media_item_id!==prior.media_item_id||row.content_hash!==prior.content_hash))throw new CandidateQueueError('conflict');
   await client.query('UPDATE metadata_provider_candidates SET status=$2,revision=revision+1,decided_by=$3,decided_at=clock_timestamp() WHERE id=$1',[id,status,actor]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,$3,'metadata_candidate',$4,$5)",[randomUUID(),actor,`metadata.candidate.${status}`,id,JSON.stringify({provider:row.provider,mediaId:row.media_item_id})]);
  });
 }
 async remove(actor:string,id:string,revision:number):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof id!=='string'||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1)throw new CandidateQueueError('invalid');
  await this.tx(async client=>{
   const profile=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);if(!profile.rowCount)throw new CandidateQueueError('forbidden');
   const row=(await client.query<CandidateRow>('SELECT * FROM metadata_provider_candidates WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!row||row.status==='pending'||row.revision!==revision)throw new CandidateQueueError('conflict');
   await client.query('DELETE FROM metadata_provider_candidates WHERE id=$1',[id]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,'metadata.candidate.removed','metadata_candidate',$3,$4)",[randomUUID(),actor,id,JSON.stringify({provider:row.provider,mediaId:row.media_item_id})]);
  });
 }
 /** Disabled in configured applications. A future trusted verifier must use
  * pinned-mount verified bytes and be coordinated with verified playback. */
 async applyTitle(actor:string,id:string,revision:number):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof id!=='string'||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1)throw new CandidateQueueError('invalid');
  const verify=this.options.verifySource;if(!verify)throw new CandidateQueueError('disabled');
  await this.tx(async client=>{
   const profile=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);if(!profile.rowCount)throw new CandidateQueueError('forbidden');
   const prior=(await client.query<{media_item_id:string;content_hash:string}>('SELECT media_item_id,content_hash FROM metadata_provider_candidates WHERE id=$1',[id])).rows[0];if(!prior)throw new CandidateQueueError('conflict');
   const sourceId=await this.lockSource(client,prior.media_item_id,prior.content_hash,true);
   const row=(await client.query<CandidateRow>('SELECT * FROM metadata_provider_candidates WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!row||row.status!=='accepted'||row.revision!==revision||row.media_item_id!==prior.media_item_id||row.content_hash!==prior.content_hash)throw new CandidateQueueError('conflict');
   const existing=await client.query("SELECT 1 FROM manual_metadata_overrides WHERE kind='music_track' AND media_item_id=$1 AND field='title'",[row.media_item_id]);
   if(existing.rowCount)throw new CandidateQueueError('conflict');
   if(!await verify({mediaId:row.media_item_id,sourceId,contentHash:row.content_hash}))throw new CandidateQueueError();
   await client.query("INSERT INTO manual_metadata_overrides(kind,media_item_id,field,value,actor_profile_id,provider_candidate_id) VALUES('music_track',$1,'title',$2,$3,$4)",[row.media_item_id,row.title,actor,row.id]);
   await client.query('UPDATE media_items SET effective_music_title=$2 WHERE id=$1',[row.media_item_id,row.title]);
   await client.query('UPDATE metadata_provider_candidates SET revision=revision+1 WHERE id=$1',[id]);
   const provenance=row.provider==='musicbrainz'?{recordingId:row.recording_id,releaseId:row.release_id}:{trackId:row.apple_track_id};
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,'metadata.candidate.title.applied','metadata_candidate',$3,$4)",[randomUUID(),actor,id,JSON.stringify({provider:row.provider,mediaId:row.media_item_id,contentHash:row.content_hash,
    ...provenance,...(this.options.recordTitleProjectionReceipt===true?{titleProjection:{version:1,field:'title',value:row.title,sourceId}}:{})})]);
  });
 }
}
