import type {Pool} from 'pg';
export class PendingReviewQueueError extends Error{constructor(readonly code:'invalid'|'forbidden'|'unavailable'='unavailable'){super('Pending uploads unavailable');}}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Read-only, opt-in admin summaries. No filesystem access or decisions. */
export class PendingReviewQueue{
 constructor(private readonly db:Pool){}
 async list(actor:string,input:{limit:number;cursor?:string}){
  if(!uuid.test(actor)||!input||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>100||input.cursor!==undefined&&(typeof input.cursor!=='string'||!uuid.test(input.cursor)))throw new PendingReviewQueueError('invalid');
  const client=await this.db.connect();let broken:Error|undefined;const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{
   await client.query('BEGIN');const admin=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);if(!admin.rowCount)throw new PendingReviewQueueError('forbidden');
   const rows=(await client.query<{id:string;ownerId:string;kind:'track'|'audiobook';title:string;filename:string;createdAt:string}>(`SELECT r.session_id AS id,r.owner_profile_id AS "ownerId",r.kind,r.title,s.filename,to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM resumable_upload_reviews r JOIN resumable_upload_sessions s ON s.id=r.session_id AND s.owner_profile_id=r.owner_profile_id AND s.status='pending_review'
    WHERE ($1::uuid IS NULL OR r.session_id>$1::uuid) AND NOT EXISTS(SELECT 1 FROM audiobook_upload_group_parts p WHERE p.session_id=r.session_id) ORDER BY r.session_id LIMIT $2`,[input.cursor??null,input.limit+1])).rows;
   if(broken)throw broken;await client.query('COMMIT');const items=rows.slice(0,input.limit);return {items,nextCursor:rows.length>input.limit?items.at(-1)!.id:null};
  }catch(error){await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}finally{client.release(broken);client.off('error',onError);}
 }
 /** Inventory of approved intent only; the operator publisher still revalidates
  * all bytes and mount generations. Never return paths, digests, or owner IDs. */
 async listApprovedPublications(actor:string,input:{kind:'track'|'audiobook';limit:number;cursor?:string}){
  if(!uuid.test(actor)||!input||!['track','audiobook'].includes(input.kind)||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>100||input.cursor!==undefined&&!uuid.test(input.cursor))throw new PendingReviewQueueError('invalid');
  const client=await this.db.connect();let broken:Error|undefined;const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{
   await client.query('BEGIN');
   const admin=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);
   if(admin.rowCount!==1)throw new PendingReviewQueueError('forbidden');
   const values=[input.cursor??null,input.limit+1];
   const rows=input.kind==='track'?
    (await client.query<{id:string;title:string}>(`
     SELECT r.session_id AS id,r.title
     FROM resumable_upload_reviews r JOIN resumable_upload_sessions s
       ON s.id=r.session_id AND s.owner_profile_id=r.owner_profile_id
     WHERE s.kind='track' AND r.kind='track' AND s.assembly_reserved
       AND s.status='approved_unpublished' AND r.status='approved_unpublished'
       AND s.received_bytes=s.size_bytes AND s.received_chunks=s.chunk_count
       AND ($1::uuid IS NULL OR r.session_id>$1::uuid)
       AND NOT EXISTS(SELECT 1 FROM audiobook_upload_group_parts p WHERE p.session_id=s.id)
       AND NOT EXISTS(SELECT 1 FROM resumable_upload_publications p WHERE p.session_id=s.id)
     ORDER BY r.session_id LIMIT $2`,values)).rows:
    (await client.query<{id:string;chapterCount:number}>(`
     SELECT g.id,g.declared_parts AS "chapterCount"
     FROM audiobook_upload_group_reviews r JOIN audiobook_upload_groups g
       ON g.id=r.group_id AND g.owner_profile_id=r.owner_profile_id AND g.manifest_sha256=r.manifest_sha256
     WHERE r.decision='approved_unpublished' AND ($1::uuid IS NULL OR g.id>$1::uuid)
       AND NOT EXISTS(SELECT 1 FROM audiobook_upload_group_catalog p WHERE p.group_id=g.id)
       AND (SELECT count(*) FROM audiobook_upload_group_parts p
        JOIN resumable_upload_sessions s ON s.id=p.session_id AND s.owner_profile_id=g.owner_profile_id
         AND s.content_sha256=p.content_sha256 AND s.kind='audiobook'
        JOIN resumable_upload_reviews cr ON cr.session_id=s.id AND cr.owner_profile_id=g.owner_profile_id
         AND cr.kind='audiobook' AND cr.status='pending'
        WHERE p.group_id=g.id AND p.ordinal<=g.declared_parts AND s.status='pending_review'
         AND s.assembly_reserved AND s.received_bytes=s.size_bytes AND s.received_chunks=s.chunk_count)=g.declared_parts
     ORDER BY g.id LIMIT $2`,values)).rows;
   if(broken)throw broken;await client.query('COMMIT');
   const items=rows.slice(0,input.limit);return {items,nextCursor:rows.length>input.limit?items.at(-1)!.id:null};
  }catch(error){await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}finally{client.release(broken);client.off('error',onError);}
 }

}
