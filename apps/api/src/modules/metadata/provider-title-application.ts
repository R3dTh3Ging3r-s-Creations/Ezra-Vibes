import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {requireActiveProviderSource,type ProviderSourceLease} from './provider-source.js';
import {readLockedTitleSelection,titleSelectionTransaction,TitleSelectionError} from './applied-title-selection-proposal.js';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Candidate={id:string;media_item_id:string;content_hash:string;status:string;revision:number;
 provider:'apple'|'musicbrainz';title:string;recording_id:string|null;release_id:string|null;apple_track_id:string|null};
/** Explicit admin operation after review. Snapshot preparation precedes this
 * transaction; the receipt, selector, candidate CAS and materialization commit
 * together, retaining any human correction. No provider value enters that slot. */
export async function applyAcceptedProviderTitle(db:Pool,actor:string,input:{candidateId:string;candidateRevision:number;titleRevision:string},lease:ProviderSourceLease):Promise<{receiptId:string;revision:string}>{
 if(!input||typeof input.candidateId!=='string'||!uuid.test(input.candidateId)||!Number.isSafeInteger(input.candidateRevision)||input.candidateRevision<1||
  typeof input.titleRevision!=='string'||!/^[0-9a-f]{64}$/.test(input.titleRevision))throw new TitleSelectionError('invalid');
 const binding=requireActiveProviderSource(lease,db);
 return titleSelectionTransaction(db,actor,binding.mediaId,async(client,track)=>{
  requireActiveProviderSource(lease,db);
  if(track.content_hash!==binding.contentHash)throw new TitleSelectionError('conflict');
  const source=await client.query(`SELECT s.id FROM source_files s JOIN source_metadata_snapshots t ON t.source_file_id=s.id
   WHERE s.id=$1 AND s.media_item_id=$2 AND s.present AND s.content_hash=$3 AND t.content_hash=$3 AND t.kind='track'
   FOR SHARE OF s,t`,[binding.sourceId,binding.mediaId,binding.contentHash]);
  if(!source.rowCount)throw new TitleSelectionError('conflict');
  const before=await readLockedTitleSelection(client,binding.mediaId,track);
  if(before.revision!==input.titleRevision||before.legacy)throw new TitleSelectionError('conflict');
  const candidate=(await client.query<Candidate>('SELECT * FROM metadata_provider_candidates WHERE id=$1 FOR UPDATE',[input.candidateId])).rows[0];
  if(!candidate||candidate.status!=='accepted'||candidate.revision!==input.candidateRevision||candidate.media_item_id!==binding.mediaId||
   candidate.content_hash!==binding.contentHash||!candidate.title.trim()||Array.from(candidate.title).length>1024||/[\u0000-\u001f\u007f]/.test(candidate.title)||
   !(candidate.provider==='apple'&&candidate.apple_track_id||candidate.provider==='musicbrainz'&&candidate.recording_id))throw new TitleSelectionError('conflict');
  const receiptId=randomUUID();
  const provenance=candidate.provider==='musicbrainz'?{recordingId:candidate.recording_id,releaseId:candidate.release_id}:{trackId:candidate.apple_track_id};
  await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
   VALUES($1,$2,'metadata.candidate.title.applied','metadata_candidate',$3,$4)`,[receiptId,actor,candidate.id,JSON.stringify({
    provider:candidate.provider,...provenance,mediaId:binding.mediaId,contentHash:binding.contentHash,
    titleProjection:{version:1,field:'title',value:candidate.title,sourceId:binding.sourceId},
   })]);
  await client.query(`INSERT INTO applied_music_title_selections(media_item_id,content_hash,receipt_id,revision) VALUES($1,$2,$3,1)
   ON CONFLICT(media_item_id) DO UPDATE SET content_hash=EXCLUDED.content_hash,receipt_id=EXCLUDED.receipt_id,
   revision=applied_music_title_selections.revision+1`,[binding.mediaId,binding.contentHash,receiptId]);
  await client.query('UPDATE metadata_provider_candidates SET revision=revision+1 WHERE id=$1',[candidate.id]);
  const after=await readLockedTitleSelection(client,binding.mediaId,track);
  if(after.projection.approvedProvider?.receiptId!==receiptId)throw new TitleSelectionError('conflict');
  await client.query('UPDATE media_items SET effective_music_title=$2 WHERE id=$1',[binding.mediaId,after.projection.effective.value]);
  // xmin participates in the title revision, so read it after materialization.
  const updated=(await client.query<{content_hash:string;version:string}>(
   'SELECT content_sha256 AS content_hash,xmin::text AS version FROM media_items WHERE id=$1',[binding.mediaId])).rows[0];
  if(!updated)throw new TitleSelectionError('unavailable');
  const committed=await readLockedTitleSelection(client,binding.mediaId,updated);
  requireActiveProviderSource(lease,db);
  return {receiptId,revision:committed.revision};
 });
}
