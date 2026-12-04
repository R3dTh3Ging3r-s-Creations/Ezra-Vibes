import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {inspectAppliedTitleProjection} from './applied-title-projection.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash=/^[0-9a-f]{64}$/;
type Command={kind:'select';receiptId:string}|{kind:'withdraw'}|{kind:'clear-manual'}|{kind:'set-manual';value:string};
type Failure='invalid'|'unavailable'|'forbidden'|'conflict';
export class TitleSelectionError extends Error {
 constructor(readonly code:Failure){super('Title selection '+code);}
}

export async function titleSelectionTransaction<T>(db:Pool,actor:string,mediaId:string,
 work:(client:PoolClient,track:{content_hash:string;version:string})=>Promise<T>){
 if(typeof actor!=='string'||typeof mediaId!=='string'||!uuid.test(actor)||!uuid.test(mediaId))throw new TitleSelectionError('invalid');
 const client=await db.connect();let broken:Error|undefined;
 const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
 try{
  await client.query("BEGIN; SET LOCAL lock_timeout='750ms'; SET LOCAL statement_timeout='5s'");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
  const track=(await client.query<{content_hash:string;version:string}>(`
   SELECT content_sha256 AS content_hash,xmin::text AS version FROM media_items
   WHERE id=$1 AND kind='track' AND availability='ready' FOR UPDATE`,[mediaId])).rows[0];
  if(!track||!track.content_hash||!hash.test(track.content_hash))throw new TitleSelectionError('unavailable');
  if(!(await client.query("SELECT 1 FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor])).rowCount)
   throw new TitleSelectionError('forbidden');
  const result=await work(client,track);
  if(broken)throw broken;
  await client.query('COMMIT');return result;
 }catch(error){
  await client.query('ROLLBACK').catch(()=>{broken??=new Error('Title selection connection unavailable');});
  throw error;
 }finally{client.release(broken);client.off('error',onError);}
}

export async function readLockedTitleSelection(client:PoolClient,mediaId:string,track:{content_hash:string;version:string}){
 const selector=(await client.query<{receipt_id:string|null;content_hash:string;revision:string}>(
  'SELECT receipt_id,content_hash,revision::text FROM applied_music_title_selections WHERE media_item_id=$1',[mediaId])).rows[0];
 const legacy=(await client.query<{candidate_id:string;value:string}>(
  `SELECT provider_candidate_id AS candidate_id,value FROM manual_metadata_overrides
   WHERE media_item_id=$1 AND kind='music_track' AND field='title' AND provider_candidate_id IS NOT NULL`,[mediaId])).rows[0];
 const receipt=selector?.content_hash===track.content_hash?selector.receipt_id:null;
 const projection=await inspectAppliedTitleProjection(client,mediaId,receipt);
 if(!projection)throw new TitleSelectionError('unavailable');
 const revision=createHash('sha256').update(JSON.stringify([mediaId,track,selector,legacy,projection])).digest('hex');
 return {projection,revision,selectedReceipt:receipt,legacy};
}

/** Bounded versioned-editor read. Requires a trusted admin context and the
 * explicitly adopted selector table; it never installs that prerequisite. */
export function inspectAppliedTitleSelection(db:Pool,actor:string,mediaId:string){
 return titleSelectionTransaction(db,actor,mediaId,async(client,track)=>{
  const {legacy,...publicState}=await readLockedTitleSelection(client,mediaId,track);
  return {...publicState,legacyProviderNeedsTransfer:legacy!==undefined};
 });
}

/** Authoritative for optional music title commands only. The previous
 * materialized title changes in the same transaction as its audit. */
export function changeAppliedTitleSelection(db:Pool,actor:string,mediaId:string,revision:string,command:Command){
 if(typeof revision!=='string'||!hash.test(revision)||!command||!['select','withdraw','clear-manual','set-manual'].includes(command.kind)
  ||(command.kind==='select'&&(typeof command.receiptId!=='string'||!uuid.test(command.receiptId))))throw new TitleSelectionError('invalid');
 if(command.kind==='set-manual'&&(typeof command.value!=='string'||!command.value.trim()||
  Array.from(command.value).length>1024||/[\u0000-\u001f\u007f]/.test(command.value)))throw new TitleSelectionError('invalid');
 return titleSelectionTransaction(db,actor,mediaId,async(client,track)=>{
  const before=await readLockedTitleSelection(client,mediaId,track);
  if(before.revision!==revision)throw new TitleSelectionError('conflict');
  if(before.legacy&&command.kind!=='select')throw new TitleSelectionError('conflict');
  if(command.kind==='select'){
   const named=await inspectAppliedTitleProjection(client,mediaId,command.receiptId.toLowerCase());
   if(!named?.approvedProvider)throw new TitleSelectionError('conflict');
   if(before.legacy){
    if(before.legacy.candidate_id!==named.approvedProvider.candidateId||before.legacy.value!==named.approvedProvider.value)
     throw new TitleSelectionError('conflict');
    await client.query(`DELETE FROM manual_metadata_overrides WHERE media_item_id=$1 AND kind='music_track'
     AND field='title' AND provider_candidate_id=$2`,[mediaId,before.legacy.candidate_id]);
   }else if(before.selectedReceipt===command.receiptId.toLowerCase())return before.projection;
  }else if(command.kind==='withdraw'&&!before.selectedReceipt)return before.projection;
  else if(command.kind==='clear-manual'&&!before.projection.correction)return before.projection;
  if(command.kind==='set-manual'||command.kind==='clear-manual'){
   await client.query(`DELETE FROM manual_metadata_overrides WHERE kind='music_track'
    AND media_item_id=$1 AND field='title' AND provider_candidate_id IS NULL`,[mediaId]);
   if(command.kind==='set-manual')await client.query(`INSERT INTO manual_metadata_overrides(kind,media_item_id,field,value,actor_profile_id)
    VALUES('music_track',$1,'title',$2,$3)`,[mediaId,command.value,actor]);
  }else{
   await client.query(`INSERT INTO applied_music_title_selections(media_item_id,content_hash,receipt_id,revision)
     VALUES($1,$2,$3,1) ON CONFLICT(media_item_id) DO UPDATE SET content_hash=EXCLUDED.content_hash,
     receipt_id=EXCLUDED.receipt_id,revision=applied_music_title_selections.revision+1`,
    [mediaId,track.content_hash,command.kind==='select'?command.receiptId.toLowerCase():null]);
  }
  const after=await readLockedTitleSelection(client,mediaId,track);
  await client.query('UPDATE media_items SET effective_music_title=$2 WHERE id=$1',[mediaId,after.projection.effective.value]);
  await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
   VALUES($1,$2,$3,'music_track',$4,$5)`,
   [randomUUID(),actor,'metadata.title.selection.'+command.kind,mediaId,
    JSON.stringify({field:'title',previousReceiptId:before.selectedReceipt,receiptId:after.selectedReceipt})]);
  return after.projection;
 });
}
