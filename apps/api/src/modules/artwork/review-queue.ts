import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';

export class ArtworkQueueError extends Error {constructor(readonly code:'invalid'|'conflict'|'capacity'|'forbidden'|'unavailable'='unavailable'){super('Artwork candidate unavailable');}}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i, hash=/^[a-f0-9]{64}$/;
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&value.trim().length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value);
export type ArtworkCandidateInput={kind:'track'|'audiobook';itemId:string;sourceType:'lookup'|'generated';provider:string;sourceReference:string;attribution:string;checksum:string;width:number;height:number};
type ArtworkReviewStatus='pending'|'approved'|'rejected';
export const isArtworkReviewStatus=(value:unknown):value is ArtworkReviewStatus=>value==='pending'||value==='approved'||value==='rejected';
type Row={id:string;item_kind:'track'|'audiobook';item_id:string;source_type:'lookup'|'generated';provider:string;source_reference:string;attribution:string;checksum:string;width:number;height:number;status:'pending'|'approved'|'rejected';revision:number};
type ListRow=Row&{item_title:string|null;decided_at:Date|null};
const mapped=(r:ListRow)=>({id:r.id,kind:r.item_kind,itemId:r.item_id,sourceType:r.source_type,provider:r.provider,sourceReference:r.source_reference,attribution:r.attribution,checksum:r.checksum,width:r.width,height:r.height,status:r.status,revision:r.revision,itemTitle:r.item_title,decidedAt:r.decided_at?.toISOString()??null});
/** Local review records only. Ingestion is a trusted internal primitive; no image is stored, fetched, previewed or applied. */
export class ArtworkReviewQueue {
 constructor(private readonly db:Pool){}
 private async tx<T>(work:(c:PoolClient)=>Promise<T>):Promise<T>{
  const c=await this.db.connect();let broken:Error|undefined;const onError=(e:Error)=>{broken??=e;};c.on('error',onError);
  try{await c.query('BEGIN');const result=await work(c);if(broken)throw broken;await c.query('COMMIT');return result;}catch(error){await c.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}finally{c.release(broken);c.off('error',onError);}
 }
 async enqueue(input:ArtworkCandidateInput):Promise<string>{
  if(!input||!['track','audiobook'].includes(input.kind)||typeof input.itemId!=='string'||!uuid.test(input.itemId)||!['lookup','generated'].includes(input.sourceType)||!text(input.provider,128)||!text(input.sourceReference,512)||!text(input.attribution,512)||typeof input.checksum!=='string'||!hash.test(input.checksum)||!Number.isInteger(input.width)||input.width<1||input.width>2048||!Number.isInteger(input.height)||input.height<1||input.height>2048)throw new ArtworkQueueError('invalid');
  return this.tx(async c=>{
   await c.query("SELECT pg_advisory_xact_lock(hashtext('artwork-review-cap'))");
   const item=await c.query(input.kind==='track'?"SELECT id FROM media_items WHERE id=$1 AND kind='track'":"SELECT id FROM audiobooks WHERE id=$1",[input.itemId]);if(!item.rowCount)throw new ArtworkQueueError();
   const counts=await c.query<{total:number;item:number}>('SELECT count(*)::int total,count(*) FILTER(WHERE item_kind=$1 AND item_id=$2)::int item FROM artwork_review_candidates',[input.kind,input.itemId]);
   if(counts.rows[0]!.total>=1000||counts.rows[0]!.item>=20)throw new ArtworkQueueError('capacity');
   const id=randomUUID();await c.query('INSERT INTO artwork_review_candidates(id,item_kind,item_id,source_type,provider,source_reference,attribution,checksum,width,height) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,input.kind,input.itemId,input.sourceType,input.provider.trim(),input.sourceReference.trim(),input.attribution.trim(),input.checksum,input.width,input.height]);return id;
  });
 }
 async list(input:{limit:number;cursor?:string;status?:ArtworkReviewStatus}){
  if(!input||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>100||input.status!==undefined&&!isArtworkReviewStatus(input.status)||input.cursor!==undefined&&(typeof input.cursor!=='string'||!uuid.test(input.cursor)))throw new ArtworkQueueError('invalid');
  const result=await this.db.query<ListRow>(`SELECT p.*,COALESCE(m.effective_music_title,b.effective_title) AS item_title
   FROM (
    SELECT * FROM artwork_review_candidates WHERE ($1::uuid IS NULL OR id>$1::uuid)
      AND ($2::text IS NULL OR status=$2::text) ORDER BY id LIMIT $3
   ) p
   LEFT JOIN media_items m ON p.item_kind='track' AND m.kind='track' AND m.id=p.item_id
   LEFT JOIN audiobooks b ON p.item_kind='audiobook' AND b.id=p.item_id
   ORDER BY p.id`,[input.cursor??null,input.status??null,input.limit+1]);
  const items=result.rows.slice(0,input.limit).map(mapped);return {items,nextCursor:result.rows.length>input.limit?items.at(-1)!.id:null,previewAvailable:false,applyAvailable:false,ingestionAvailable:false};
 }
 async decide(actor:string,id:string,revision:number,status:'approved'|'rejected'):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof id!=='string'||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1||!['approved','rejected'].includes(status))throw new ArtworkQueueError('invalid');
  await this.tx(async c=>{const admin=await c.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);if(!admin.rowCount)throw new ArtworkQueueError('forbidden');
   const row=(await c.query<Row>('SELECT * FROM artwork_review_candidates WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!row||row.revision!==revision||row.status!=='pending')throw new ArtworkQueueError('conflict');
   await c.query('UPDATE artwork_review_candidates SET status=$2,revision=revision+1,decided_by=$3,decided_at=clock_timestamp() WHERE id=$1',[id,status,actor]);
   await c.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,$3,'artwork_candidate',$4,$5)",[randomUUID(),actor,`artwork.candidate.${status}`,id,JSON.stringify({kind:row.item_kind,itemId:row.item_id,sourceType:row.source_type,provider:row.provider,sourceReference:row.source_reference,attribution:row.attribution,checksum:row.checksum,width:row.width,height:row.height})]);
  });
 }
 /** Inactive review intent only. No route, dispatch, requeue or publication. */
 async recordReplacementIntent(actor:string,id:string,revision:number):Promise<{id:string;replayed:boolean}>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof id!=='string'||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1)throw new ArtworkQueueError('invalid');
  return this.tx(async c=>{
   await c.query("SET LOCAL lock_timeout='750ms'");
   await c.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   const admin=await c.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);
   if(!admin.rowCount)throw new ArtworkQueueError('forbidden');
   const candidate=(await c.query<Row>('SELECT * FROM artwork_review_candidates WHERE id=$1 FOR UPDATE',[id])).rows[0];
   if(!candidate||candidate.status!=='rejected'||candidate.revision!==revision)throw new ArtworkQueueError('conflict');
   // Keep the selected catalog epoch stable until this intent commits,
   // including writers that use migration 043 instead of the advisory lock.
   const epoch=(await c.query<{epoch:string}>('SELECT epoch::text AS epoch FROM artwork_target_epochs WHERE kind=$1 AND item_id=$2 FOR SHARE',[candidate.item_kind,candidate.item_id])).rows[0]?.epoch;
   if(epoch===undefined)throw new ArtworkQueueError('conflict');
   const prior=(await c.query<{id:string;same_issuer:boolean;target_epoch:string;revision:string}>(`SELECT id,actor_profile_id=$2 AS same_issuer,
    details->>'targetEpoch' AS target_epoch,details->>'revision' AS revision FROM admin_audit_events
    WHERE action='artwork.candidate.replacement_requested' AND target_type='artwork_candidate' AND target_id=$1
    ORDER BY id LIMIT 2`,[id,actor])).rows;
   if(prior.length){
    const [receipt]=prior;
    if(prior.length!==1||!receipt?.same_issuer||receipt.target_epoch!==epoch||receipt.revision!==String(revision))throw new ArtworkQueueError('conflict');
    return {id:receipt.id,replayed:true};
   }
   const eventId=randomUUID();
   await c.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
    VALUES($1,$2,'artwork.candidate.replacement_requested','artwork_candidate',$3,$4)`,
    [eventId,actor,id,JSON.stringify({revision,targetEpoch:epoch,kind:candidate.item_kind,itemId:candidate.item_id,sourceType:candidate.source_type,provider:candidate.provider,sourceReference:candidate.source_reference,attribution:candidate.attribution,checksum:candidate.checksum,width:candidate.width,height:candidate.height})]);
   return {id:eventId,replayed:false};
  });
 }
 async remove(actor:string,id:string,revision:number):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof id!=='string'||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1)throw new ArtworkQueueError('invalid');
  await this.tx(async c=>{const admin=await c.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);if(!admin.rowCount)throw new ArtworkQueueError('forbidden');
   const row=(await c.query<Row>('SELECT * FROM artwork_review_candidates WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!row||row.status==='pending'||row.revision!==revision)throw new ArtworkQueueError('conflict');
   await c.query('DELETE FROM artwork_review_candidates WHERE id=$1',[id]);await c.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,'artwork.candidate.removed','artwork_candidate',$3,$4)",[randomUUID(),actor,id,JSON.stringify({kind:row.item_kind,itemId:row.item_id,sourceType:row.source_type,provider:row.provider,sourceReference:row.source_reference,attribution:row.attribution,checksum:row.checksum,width:row.width,height:row.height})]);
  });
 }
}
