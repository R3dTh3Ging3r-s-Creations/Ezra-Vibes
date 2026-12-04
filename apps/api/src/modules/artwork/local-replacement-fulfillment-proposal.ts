import {createHash,randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {ArtworkQueueError} from './review-queue.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][a-f0-9]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxBytes=2*1024*1024;
const edge=(value:number)=>Number.isSafeInteger(value)&&value>=1&&value<=2048;

type Claim={candidate_id:string;source_sha256:string;width:number;height:number;present:boolean};
type Receipt={target_id:string;kind:'track'|'audiobook';item_id:string;target_epoch:string;revision:string};

/** Draft only. One receipt can queue one local generated candidate forever.
 * The queue commit does not claim that an image was decoded, readied or approved.
 * This must never be registered against a database without the reviewed marker table. */
export async function queueLocalReplacementProposal(db:Pool,actor:string,receiptId:string,input:Uint8Array,width:number,height:number,expected?:{id:string;revision:number}){
 if(typeof actor!=='string'||typeof receiptId!=='string'||!uuid.test(actor)||!uuid.test(receiptId)||
   !(input instanceof Uint8Array)||input.byteLength<1||input.byteLength>maxBytes||!edge(width)||!edge(height)||
   (expected&&(!uuid.test(expected.id)||!Number.isSafeInteger(expected.revision)||expected.revision<1||expected.revision>2147483647)))
  throw new ArtworkQueueError('invalid');
 const checksum=createHash('sha256').update(input).digest('hex');
 const client=await db.connect();
 let broken:Error|undefined;
 const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
 try{
  await client.query("BEGIN; SET LOCAL lock_timeout='750ms'; SET LOCAL statement_timeout='5s'");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('artwork-review-cap'))");
  const admin=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);
  if(!admin.rowCount)throw new ArtworkQueueError('forbidden');
  const receipt=(await client.query<Receipt>(`
   SELECT target_id,details->>'kind' AS kind,details->>'itemId' AS item_id,
    details->>'targetEpoch' AS target_epoch,details->>'revision' AS revision FROM admin_audit_events
   WHERE id=$1 AND actor_profile_id=$2 AND action='artwork.candidate.replacement_requested'
    AND target_type='artwork_candidate' FOR UPDATE`,[receiptId,actor])).rows[0];
  if(!receipt||!uuid.test(receipt.target_id)||!uuid.test(receipt.item_id)||
   (receipt.kind!=='track'&&receipt.kind!=='audiobook')||!/^\d+$/.test(receipt.target_epoch))throw new ArtworkQueueError('conflict');
  if(expected&&(receipt.target_id!==expected.id.toLowerCase()||receipt.revision!==String(expected.revision)||
   !(await client.query("SELECT 1 FROM artwork_review_candidates WHERE id=$1 AND revision=$2 AND status='rejected' FOR SHARE",[expected.id,expected.revision])).rowCount))
   throw new ArtworkQueueError('conflict');
  // Serialize agreement with the deferred catalog epoch update, not just
  // catalog writers that cooperate with the advisory lock.
  const epoch=(await client.query<{current:string}>(
   'SELECT epoch::text AS current FROM artwork_target_epochs WHERE kind=$1 AND item_id=$2 FOR SHARE',[receipt.kind,receipt.item_id])).rows[0];
  if(!epoch||epoch.current!==receipt.target_epoch)throw new ArtworkQueueError('conflict');
  const prior=(await client.query<Claim>(`SELECT f.candidate_id,f.source_sha256,f.width,f.height,c.id IS NOT NULL AS present
   FROM artwork_replacement_fulfillments f LEFT JOIN artwork_review_candidates c ON c.id=f.candidate_id
   WHERE f.receipt_id=$1 AND f.queued_at IS NOT NULL`,[receiptId])).rows[0];
  const complete=async <T>(result:T)=>{
   if(broken)throw broken;
   await client.query('COMMIT');
   return result;
  };
  if(prior){
   if(prior.source_sha256!==checksum||prior.width!==width||prior.height!==height)throw new ArtworkQueueError('conflict');
   return await complete({candidateId:prior.candidate_id,status:prior.present?'recorded' as const:'retired' as const,replayed:true});
  }
  const item=await client.query(receipt.kind==='track'
   ?"SELECT id FROM media_items WHERE id=$1 AND kind='track' AND availability='ready'"
   :'SELECT id FROM audiobooks WHERE id=$1',[receipt.item_id]);
  if(!item.rowCount)throw new ArtworkQueueError('conflict');
  const limits=(await client.query<{total:number;item:number}>(
   'SELECT count(*)::int AS total,count(*) FILTER(WHERE item_kind=$1 AND item_id=$2)::int AS item FROM artwork_review_candidates',
   [receipt.kind,receipt.item_id])).rows[0]!;
  if(limits.total>=1000||limits.item>=20)throw new ArtworkQueueError('capacity');
  const candidateId=randomUUID();
  await client.query(`INSERT INTO artwork_replacement_fulfillments(receipt_id,candidate_id,item_kind,item_id,source_sha256,width,height)
   VALUES($1,$2,$3,$4,$5,$6,$7)`,[receiptId,candidateId,receipt.kind,receipt.item_id,checksum,width,height]);
  await client.query(`INSERT INTO artwork_review_candidates(id,item_kind,item_id,source_type,provider,source_reference,attribution,checksum,width,height)
   VALUES($1,$2,$3,'generated','Local generated artwork',$4,'Local fixture',$5,$6,$7)`,
   [candidateId,receipt.kind,receipt.item_id,'replacement:'+receiptId.toLowerCase(),checksum,width,height]);
  return await complete({candidateId,status:'recorded' as const,replayed:false});
 }catch(error){
  await client.query('ROLLBACK').catch(()=>{broken??=new Error('Artwork replacement transaction unavailable');});
  throw error;
 }finally{client.release(broken);client.off('error',onError);}
}
