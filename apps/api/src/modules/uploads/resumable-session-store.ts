import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {normalizedAudioExtension} from '../media/format-policy.js';

/** Private reservation/receipt primitives only. A receipt must be recorded
 * only after a future quarantine writer has safely persisted and verified the
 * corresponding bytes. No route or publication bridge calls this yet. */
export class ResumableUploadError extends Error {constructor(readonly code:'invalid'|'unavailable'|'conflict'|'capacity'='unavailable'){super('Upload session unavailable');}}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash=/^[a-f0-9]{64}$/;
const maxChunk=4*1024*1024,maxFile=2*1024*1024*1024,maxOwner=4*1024*1024*1024,maxGlobal=8*1024*1024*1024;
// Deterministic, domain-separated UUIDv8 following the RFC 9562 version/variant layout.
function requestSessionId(ownerId:string,requestId:string):string{
 const value=createHash('sha256').update('ezra:resumable-upload:request:v1:').update(ownerId.toLowerCase()).update(':').update(requestId.toLowerCase()).digest();
 value[6]=(value[6]!&0x0f)|0x80;value[8]=(value[8]!&0x3f)|0x80;
 const hex=value.subarray(0,16).toString('hex');
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
const isAbandonedSql = `s.status NOT IN ('approved_unpublished','published_cleanup_pending')
 AND ((s.status='receiving' AND s.expires_at<=clock_timestamp())
   OR NOT EXISTS(SELECT 1 FROM profiles p WHERE p.id=s.owner_profile_id))`;
const validId=(value:unknown):value is string=>typeof value==='string'&&uuid.test(value);
export type CreateUploadInput={ownerId:string;kind:'track'|'audiobook';filename:string;sizeBytes:number;contentHash:string;backupConfirmed:boolean;chunkSize:number;ttlSeconds:number;requestId?:string};
export interface UploadSession {id:string;ownerId:string;kind:'track'|'audiobook';filename:string;sizeBytes:number;contentHash:string;chunkSize:number;chunkCount:number;receivedBytes:number;receivedChunks:number;status:'receiving'|'pending_review'|'approved_unpublished'|'published_cleanup_pending';expiresAt:string}
export type UploadMemberProgress = Pick<UploadSession,'id'|'kind'|'sizeBytes'|'chunkSize'|'chunkCount'|'receivedBytes'|'receivedChunks'|'expiresAt'> & {
 status: UploadSession['status'] | 'expired';
 receivedChunkIndexes: number[];
};
type SessionRow={id:string;owner_profile_id:string;kind:'track'|'audiobook';filename:string;size_bytes:string;content_sha256:string;chunk_size:number;chunk_count:number;received_bytes:string;received_chunks:number;assembly_reserved:boolean;status:'receiving'|'pending_review'|'approved_unpublished'|'published_cleanup_pending';expires_at:Date};
type ChunkInput={sessionId:string;ownerId:string;index:number;sizeBytes:number;sha256:string};
export type UploadChunkReceipt={index:number;sizeBytes:number;sha256:string};
function mapped(row:SessionRow):UploadSession{return {id:row.id,ownerId:row.owner_profile_id,kind:row.kind,filename:row.filename,sizeBytes:Number(row.size_bytes),contentHash:row.content_sha256,chunkSize:row.chunk_size,chunkCount:row.chunk_count,receivedBytes:Number(row.received_bytes),receivedChunks:row.received_chunks,status:row.status,expiresAt:row.expires_at.toISOString()};}

export class ResumableSessionStore {
 constructor(private readonly database:Pool){}
 private async tx<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.database.connect();let failure:Error|undefined;
  const onError=(error:Error)=>{failure??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const result=await work(client);if(failure)throw failure;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{failure??=new Error('Database unavailable');});throw error;}
  finally{client.release(failure);client.off('error',onError);}
 }
 async create(input:CreateUploadInput):Promise<UploadSession>{
  const prepared=this.prepareCreate(input);
  return this.tx(client=>this.reservePrepared(client,input,prepared));
 }
 /** A group binds the newly reserved session in this same caller transaction.
  * null forbids adopting a pre-existing standalone session; an exact id only
  * allows replay of the already bound slot. */
 async createInTransaction(client:PoolClient,input:CreateUploadInput,binding:{existingSessionId:string|null}):Promise<UploadSession>{
  return this.reservePrepared(client,input,this.prepareCreate(input),binding);
 }
 private prepareCreate(input:CreateUploadInput){
  if(!input||!validId(input.ownerId)||!['track','audiobook'].includes(input.kind)||typeof input.filename!=='string'||!input.filename.trim()||input.filename.length>255||/[\\/\u0000-\u001f\u007f]/.test(input.filename)||input.filename==='.'||input.filename==='..'||!Number.isSafeInteger(input.sizeBytes)||input.sizeBytes<1||input.sizeBytes>maxFile||typeof input.contentHash!=='string'||!hash.test(input.contentHash)||input.backupConfirmed!==true||!Number.isSafeInteger(input.chunkSize)||input.chunkSize<1||input.chunkSize>maxChunk||!Number.isSafeInteger(input.ttlSeconds)||input.ttlSeconds<60||input.ttlSeconds>604800||(input.requestId!==undefined&&!validId(input.requestId)))throw new ResumableUploadError('invalid');
  const extension=normalizedAudioExtension(input.filename),count=Math.ceil(input.sizeBytes/input.chunkSize);
  if(!extension||count>10000)throw new ResumableUploadError('invalid');
  const id=input.requestId?requestSessionId(input.ownerId,input.requestId):randomUUID();
  return {id,extension,count};
 }
 private async reservePrepared(client:PoolClient,input:CreateUploadInput,{id,extension,count}:ReturnType<ResumableSessionStore['prepareCreate']>,binding?:{existingSessionId:string|null}):Promise<UploadSession>{
  if(binding&&(!input.requestId||binding.existingSessionId!==null&&binding.existingSessionId!==id))throw new ResumableUploadError('conflict');
   // Profile first matches account deletion; no budget holder waits for it.
   const actor=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[input.ownerId]);if(!actor.rowCount)throw new ResumableUploadError();
   const global=(await client.query<{reserved_bytes:string;sessions:number}>('SELECT reserved_bytes,sessions FROM resumable_upload_budget WHERE singleton=true FOR UPDATE')).rows[0];
   if(!global)throw new ResumableUploadError();
   if(input.requestId){
    const prior=(await client.query<SessionRow & {expired:boolean}>(
     "SELECT *, (status='receiving' AND expires_at<=clock_timestamp()) AS expired FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE",
     [id,input.ownerId])).rows[0];
    if(prior){
     if(binding?.existingSessionId===null||prior.expired||prior.kind!==input.kind||prior.filename!==input.filename.trim()
      ||Number(prior.size_bytes)!==input.sizeBytes||prior.content_sha256!==input.contentHash||prior.chunk_size!==input.chunkSize)
      throw new ResumableUploadError('conflict');
     return mapped(prior);
    }
   }

   if(binding?.existingSessionId)throw new ResumableUploadError('conflict');
   await client.query('INSERT INTO resumable_upload_owner_budget(owner_profile_id) VALUES($1) ON CONFLICT DO NOTHING',[input.ownerId]);
   const owner=(await client.query<{reserved_bytes:string;sessions:number}>('SELECT reserved_bytes,sessions FROM resumable_upload_owner_budget WHERE owner_profile_id=$1 FOR UPDATE',[input.ownerId])).rows[0];
   if(!owner)throw new ResumableUploadError();
   if(global.sessions>=100||owner.sessions>=8||Number(global.reserved_bytes)+input.sizeBytes>maxGlobal||Number(owner.reserved_bytes)+input.sizeBytes>maxOwner)throw new ResumableUploadError('capacity');
   const result=await client.query<SessionRow>(`INSERT INTO resumable_upload_sessions(id,owner_profile_id,kind,filename,extension,size_bytes,content_sha256,chunk_size,chunk_count,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+$10::integer*interval '1 second') RETURNING *`,[id,input.ownerId,input.kind,input.filename.trim(),extension,input.sizeBytes,input.contentHash,input.chunkSize,count,input.ttlSeconds]);
   await client.query('UPDATE resumable_upload_budget SET reserved_bytes=reserved_bytes+$1,sessions=sessions+1 WHERE singleton=true',[input.sizeBytes]);
   await client.query('UPDATE resumable_upload_owner_budget SET reserved_bytes=reserved_bytes+$2,sessions=sessions+1 WHERE owner_profile_id=$1',[input.ownerId,input.sizeBytes]);
   return mapped(result.rows[0]!);
 }
 async get(sessionId:string,ownerId:string):Promise<UploadSession|null>{
  if(!validId(sessionId)||!validId(ownerId))throw new ResumableUploadError('invalid');
  const result=await this.database.query<SessionRow>('SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2',[sessionId,ownerId]);
  return result.rows[0]?mapped(result.rows[0]):null;
 }
 async getInTransaction(client:PoolClient,sessionId:string,ownerId:string):Promise<UploadSession|null>{
  if(!validId(sessionId)||!validId(ownerId))throw new ResumableUploadError('invalid');
  const result=await client.query<SessionRow>('SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2',[sessionId,ownerId]);
  return result.rows[0]?mapped(result.rows[0]):null;
 }
 async getMemberProgress(sessionId:string,ownerId:string):Promise<UploadMemberProgress|null>{
  if(!validId(sessionId)||!validId(ownerId))throw new ResumableUploadError('invalid');
  type Row=Pick<SessionRow,'id'|'kind'|'size_bytes'|'chunk_size'|'chunk_count'|'received_bytes'|'received_chunks'|'expires_at'> & {
   status: UploadMemberProgress['status']; received_chunk_indexes:number[];
  };
  const result=await this.database.query<Row>(`SELECT s.id,s.kind,s.size_bytes,s.chunk_size,s.chunk_count,s.received_bytes,s.received_chunks,s.expires_at,
   CASE WHEN s.status='receiving' AND s.expires_at<=clock_timestamp() THEN 'expired' ELSE s.status END AS status,
   ARRAY(SELECT c.chunk_index FROM resumable_upload_chunks c WHERE c.session_id=s.id ORDER BY c.chunk_index LIMIT 10000) AS received_chunk_indexes
   FROM resumable_upload_sessions s WHERE s.id=$1 AND s.owner_profile_id=$2`,[sessionId,ownerId]);
  const row=result.rows[0];
  if(!row)return null;
  return {id:row.id,kind:row.kind,status:row.status,sizeBytes:Number(row.size_bytes),chunkSize:row.chunk_size,chunkCount:row.chunk_count,
   receivedBytes:Number(row.received_bytes),receivedChunks:row.received_chunks,receivedChunkIndexes:row.received_chunk_indexes,expiresAt:row.expires_at.toISOString()};
 }
 async recordChunk(input:ChunkInput,persist:()=>Promise<void>):Promise<{duplicate:boolean}>{
  if(!input||typeof persist!=='function'||!validId(input.sessionId)||!validId(input.ownerId)||!Number.isSafeInteger(input.index)||input.index<0||input.index>=10000||!Number.isSafeInteger(input.sizeBytes)||input.sizeBytes<1||input.sizeBytes>maxChunk||typeof input.sha256!=='string'||!hash.test(input.sha256))throw new ResumableUploadError('invalid');
  return this.tx(async client=>{
   const actor=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[input.ownerId]);if(!actor.rowCount)throw new ResumableUploadError();
   const session=(await client.query<SessionRow>(`SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 AND status='receiving' AND expires_at>clock_timestamp() FOR UPDATE`,[input.sessionId,input.ownerId])).rows[0];
   if(!session||input.index>=session.chunk_count)throw new ResumableUploadError();
   const expected=Math.min(session.chunk_size,Number(session.size_bytes)-input.index*session.chunk_size);
   if(input.sizeBytes!==expected)throw new ResumableUploadError('invalid');
   const prior=(await client.query<{size_bytes:number;sha256:string}>('SELECT size_bytes,sha256 FROM resumable_upload_chunks WHERE session_id=$1 AND chunk_index=$2',[input.sessionId,input.index])).rows[0];
   if(prior){
    if(prior.size_bytes!==input.sizeBytes||prior.sha256!==input.sha256)throw new ResumableUploadError('conflict');
    await persist();
    // Re-run the deferred DB-clock expiry check even on a retry.
    await client.query('UPDATE resumable_upload_chunks SET sha256=sha256 WHERE session_id=$1 AND chunk_index=$2',[input.sessionId,input.index]);
    return {duplicate:true};
   }
   await persist();
   await client.query('INSERT INTO resumable_upload_chunks(session_id,chunk_index,size_bytes,sha256) VALUES($1,$2,$3,$4)',[input.sessionId,input.index,input.sizeBytes,input.sha256]);
   const updated=await client.query(`UPDATE resumable_upload_sessions SET received_bytes=received_bytes+$3,received_chunks=received_chunks+1 WHERE id=$1 AND owner_profile_id=$2 AND status='receiving' AND expires_at>clock_timestamp()`,[input.sessionId,input.ownerId,input.sizeBytes]);
   if(updated.rowCount!==1)throw new ResumableUploadError();
   return {duplicate:false};
  });
 }
 /** Internal verification contract; callback must not publish or persist an
  * authorization. A later copy must verify the bytes again. */
 async verifyComplete(sessionId:string,ownerId:string,verify:(session:UploadSession,chunks:readonly UploadChunkReceipt[])=>Promise<void>):Promise<void>{
  await this.withComplete(sessionId,ownerId,false,verify);
 }
 /** The trusted assembler must stay private and is responsible for durable,
  * bounded writes; reservation is rechecked while the session is locked. */
 async assembleComplete(sessionId:string,ownerId:string,assemble:(session:UploadSession,chunks:readonly UploadChunkReceipt[])=>Promise<void>):Promise<void>{
  await this.withComplete(sessionId,ownerId,true,assemble);
 }
 private async withComplete(sessionId:string,ownerId:string,requireAssembly:boolean,verify:(session:UploadSession,chunks:readonly UploadChunkReceipt[])=>Promise<void>):Promise<void>{
  if(!validId(sessionId)||!validId(ownerId)||typeof verify!=='function')throw new ResumableUploadError('invalid');
  await this.tx(async client=>{
   const actor=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[ownerId]);if(!actor.rowCount)throw new ResumableUploadError();
   const session=(await client.query<SessionRow>(`SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 AND status='receiving' AND expires_at>clock_timestamp() FOR UPDATE`,[sessionId,ownerId])).rows[0];
   if(!session||requireAssembly&&!session.assembly_reserved||session.received_chunks!==session.chunk_count||Number(session.received_bytes)!==Number(session.size_bytes))throw new ResumableUploadError();
   const result=await client.query<{chunk_index:number;size_bytes:number;sha256:string}>('SELECT chunk_index,size_bytes,sha256 FROM resumable_upload_chunks WHERE session_id=$1 ORDER BY chunk_index',[sessionId]);
   if(result.rows.length!==session.chunk_count)throw new ResumableUploadError();
   const chunks=result.rows.map((row,index)=>{
    const expected=Math.min(session.chunk_size,Number(session.size_bytes)-index*session.chunk_size);
    if(row.chunk_index!==index||row.size_bytes!==expected||!hash.test(row.sha256))throw new ResumableUploadError();
    return {index,sizeBytes:row.size_bytes,sha256:row.sha256};
   });
   await verify(mapped(session),chunks);
   // Deferred receipt trigger rechecks DB-clock expiry at transaction commit.
   const touched=await client.query('UPDATE resumable_upload_chunks SET sha256=sha256 WHERE session_id=$1 AND chunk_index=0',[sessionId]);if(touched.rowCount!==1)throw new ResumableUploadError();
  });
 }
 /** Reserve space for a second complete copy before assembly. This does not
  * create or authorize any file; cleanup retains both reservations until the
  * trusted remover has durably removed every associated byte. */
 async reserveAssembly(sessionId:string,ownerId:string):Promise<boolean>{
  if(!validId(sessionId)||!validId(ownerId))throw new ResumableUploadError('invalid');
  return this.tx(async client=>{
   const actor=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[ownerId]);if(!actor.rowCount)throw new ResumableUploadError();
   const global=(await client.query<{reserved_bytes:string}>('SELECT reserved_bytes FROM resumable_upload_budget WHERE singleton=true FOR UPDATE')).rows[0];
   const budget=(await client.query<{reserved_bytes:string}>('SELECT reserved_bytes FROM resumable_upload_owner_budget WHERE owner_profile_id=$1 FOR UPDATE',[ownerId])).rows[0];if(!global||!budget)throw new ResumableUploadError();
   const session=(await client.query<SessionRow>("SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 AND status='receiving' AND expires_at>clock_timestamp() FOR UPDATE",[sessionId,ownerId])).rows[0];
   if(!session||session.received_chunks!==session.chunk_count||Number(session.received_bytes)!==Number(session.size_bytes))throw new ResumableUploadError();
   const rows=await client.query<{chunk_index:number;size_bytes:number;sha256:string}>('SELECT chunk_index,size_bytes,sha256 FROM resumable_upload_chunks WHERE session_id=$1 ORDER BY chunk_index',[sessionId]);
   if(rows.rows.length!==session.chunk_count||rows.rows.some((row,index)=>row.chunk_index!==index||row.size_bytes!==Math.min(session.chunk_size,Number(session.size_bytes)-index*session.chunk_size)||!hash.test(row.sha256)))throw new ResumableUploadError();
   const duplicate=session.assembly_reserved;
   if(!duplicate){
    if(Number(global.reserved_bytes)+Number(session.size_bytes)>maxGlobal||Number(budget.reserved_bytes)+Number(session.size_bytes)>maxOwner)throw new ResumableUploadError('capacity');
    await client.query('UPDATE resumable_upload_budget SET reserved_bytes=reserved_bytes+$1 WHERE singleton=true',[session.size_bytes]);
    await client.query('UPDATE resumable_upload_owner_budget SET reserved_bytes=reserved_bytes+$2 WHERE owner_profile_id=$1',[ownerId,session.size_bytes]);
    await client.query('UPDATE resumable_upload_sessions SET assembly_reserved=true WHERE id=$1',[sessionId]);
   }
   const touched=await client.query('UPDATE resumable_upload_chunks SET sha256=sha256 WHERE session_id=$1 AND chunk_index=0',[sessionId]);if(touched.rowCount!==1)throw new ResumableUploadError();
   return !duplicate;
  });
 }
 /** Private DB transition only. The validator must independently verify the
  * actual reserved assembly under the I/O fence; this callback is trusted and
  * is not exposed to HTTP. No playable media is created. */
 async stageReview(sessionId:string,ownerId:string,validate:(session:UploadSession)=>Promise<{title:string;metadata:unknown}>):Promise<{reviewId:string;state:'pending'}>{
  if(!validId(sessionId)||!validId(ownerId)||typeof validate!=='function')throw new ResumableUploadError('invalid');
  return this.tx(async client=>{
   const actor=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[ownerId]);if(!actor.rowCount)throw new ResumableUploadError();
   const session=(await client.query<SessionRow>('SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE',[sessionId,ownerId])).rows[0];if(!session)throw new ResumableUploadError();
   if(session.status==='pending_review'){
    const review=await client.query('SELECT session_id FROM resumable_upload_reviews WHERE session_id=$1 AND owner_profile_id=$2',[sessionId,ownerId]);if(!review.rowCount)throw new ResumableUploadError();return {reviewId:sessionId,state:'pending'};
   }
   if(!session.assembly_reserved||session.received_chunks!==session.chunk_count||Number(session.received_bytes)!==Number(session.size_bytes))throw new ResumableUploadError();
   const live=await client.query('SELECT 1 FROM resumable_upload_sessions WHERE id=$1 AND expires_at>clock_timestamp()',[sessionId]);if(!live.rowCount)throw new ResumableUploadError();
   const rows=await client.query<{chunk_index:number;size_bytes:number;sha256:string}>('SELECT chunk_index,size_bytes,sha256 FROM resumable_upload_chunks WHERE session_id=$1 ORDER BY chunk_index',[sessionId]);
   if(rows.rows.length!==session.chunk_count||rows.rows.some((row,index)=>row.chunk_index!==index||row.size_bytes!==Math.min(session.chunk_size,Number(session.size_bytes)-index*session.chunk_size)||!hash.test(row.sha256)))throw new ResumableUploadError();
   const result=await validate(mapped(session));
   if(!result||typeof result.title!=='string'||!result.title.trim()||result.title.length>1024||/[\u0000-\u001f\u007f]/.test(result.title)||!result.metadata||typeof result.metadata!=='object'||Array.isArray(result.metadata))throw new ResumableUploadError('invalid');
   let metadata:string;try{metadata=JSON.stringify(result.metadata);if(typeof metadata!=='string'||Buffer.byteLength(metadata,'utf8')>512*1024)throw Error();}catch{throw new ResumableUploadError('invalid');}
   await client.query('INSERT INTO resumable_upload_reviews(session_id,owner_profile_id,kind,title,metadata) VALUES($1,$2,$3,$4,$5)',[session.id,ownerId,session.kind,result.title.trim(),metadata]);
   const updated=await client.query("UPDATE resumable_upload_sessions SET status='pending_review' WHERE id=$1 AND status='receiving' AND expires_at>clock_timestamp()",[sessionId]);if(updated.rowCount!==1)throw new ResumableUploadError();
   return {reviewId:sessionId,state:'pending'};
  });
 }
 /** Dormant receiver-side attestation for handoff to a private staging owner.
  * Only an internal verifier may call this; there is no corresponding route. */
 async attestPendingTrack(ownerId:string,requestId:string,contentHash:string,validate:(session:UploadSession)=>Promise<unknown>):Promise<{reviewId:string;ownerId:string;requestId:string;contentHash:string;sizeBytes:number;state:'pending'}>{
  if(!validId(ownerId)||!validId(requestId)||!hash.test(contentHash))throw new ResumableUploadError('invalid');
  const reviewId=requestSessionId(ownerId,requestId);
  return this.tx(async client=>{
   const owner=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[ownerId]);
   if(!owner.rowCount)throw new ResumableUploadError();
   const session=(await client.query<SessionRow>(`SELECT s.* FROM resumable_upload_sessions s
    JOIN resumable_upload_reviews r ON r.session_id=s.id AND r.owner_profile_id=s.owner_profile_id
    WHERE s.id=$1 AND s.owner_profile_id=$2 AND s.content_sha256=$3
    AND s.status='pending_review' AND s.kind='track' AND s.extension='.flac' AND s.assembly_reserved
    AND r.status='pending' AND r.kind='track' FOR SHARE OF s,r`,[reviewId,ownerId,contentHash])).rows[0];
   if(!session)throw new ResumableUploadError();
   await validate(mapped(session));
   return {reviewId,ownerId,requestId,contentHash,sizeBytes:Number(session.size_bytes),state:'pending'};
  });
 }
 /** Internal rejection only. A trusted fenced remover must remove and sync
  * all session files before returning; no route invokes this primitive. */
 async rejectReview(sessionId:string,adminId:string,remove:(sessionId:string,chunkCount:number,assemblyReserved:boolean)=>Promise<void>):Promise<void>{
  if(!validId(sessionId)||!validId(adminId)||typeof remove!=='function')throw new ResumableUploadError('invalid');
  await this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[adminId]);if(!actor.rowCount)throw new ResumableUploadError();
   const lookup=await client.query<{owner_profile_id:string}>('SELECT owner_profile_id FROM resumable_upload_sessions WHERE id=$1',[sessionId]);const owner=lookup.rows[0]?.owner_profile_id;if(!owner)throw new ResumableUploadError();
   const global=await client.query('SELECT singleton FROM resumable_upload_budget WHERE singleton=true FOR UPDATE');if(!global.rowCount)throw new ResumableUploadError();
   const ownerBudget=await client.query('SELECT owner_profile_id FROM resumable_upload_owner_budget WHERE owner_profile_id=$1 FOR UPDATE',[owner]);if(!ownerBudget.rowCount)throw new ResumableUploadError();
   const session=(await client.query<SessionRow>("SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 AND status='pending_review' FOR UPDATE",[sessionId,owner])).rows[0];if(!session)throw new ResumableUploadError();
   if((await client.query('SELECT 1 FROM audiobook_upload_group_parts WHERE session_id=$1',[sessionId])).rowCount!==0)throw new ResumableUploadError('conflict');
   const review=(await client.query<{kind:string;title:string}>('SELECT kind,title FROM resumable_upload_reviews WHERE session_id=$1 AND owner_profile_id=$2 FOR UPDATE',[sessionId,owner])).rows[0];if(!review)throw new ResumableUploadError();
   await remove(session.id,session.chunk_count,session.assembly_reserved);
   await client.query('DELETE FROM resumable_upload_chunks WHERE session_id=$1',[session.id]);await client.query('DELETE FROM resumable_upload_sessions WHERE id=$1',[session.id]);
   const reserved=(BigInt(session.size_bytes)*(session.assembly_reserved?2n:1n)).toString();
   const a=await client.query('UPDATE resumable_upload_budget SET reserved_bytes=reserved_bytes-$1,sessions=sessions-1 WHERE singleton=true AND reserved_bytes>=$1 AND sessions>0',[reserved]);
   const b=await client.query('UPDATE resumable_upload_owner_budget SET reserved_bytes=reserved_bytes-$2,sessions=sessions-1 WHERE owner_profile_id=$1 AND reserved_bytes>=$2 AND sessions>0',[owner,reserved]);if(a.rowCount!==1||b.rowCount!==1)throw new ResumableUploadError();
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,'resumable_upload.rejected','resumable_upload',$3,$4)",[randomUUID(),adminId,session.id,JSON.stringify({ownerId:owner,kind:review.kind,title:review.title})]);
  });
 }
 /** Private approval intent only. The trusted validator must hold the physical
  * fence and check the current assembly. Publication must independently hash
  * the exact copied bytes; this method never creates playable media. */
 async approveReview(sessionId:string,adminId:string,validate:(session:UploadSession)=>Promise<void>):Promise<{reviewId:string;state:'approved_unpublished'}>{
  if(!validId(sessionId)||!validId(adminId)||typeof validate!=='function')throw new ResumableUploadError('invalid');
  return this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[adminId]);if(!actor.rowCount)throw new ResumableUploadError();
   const lookup=await client.query<{owner_profile_id:string}>('SELECT owner_profile_id FROM resumable_upload_sessions WHERE id=$1',[sessionId]);const owner=lookup.rows[0]?.owner_profile_id;if(!owner)throw new ResumableUploadError();
   const ownerProfile=await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE',[owner]);
   const session=(await client.query<SessionRow>('SELECT * FROM resumable_upload_sessions WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE',[sessionId,owner])).rows[0];if(!session)throw new ResumableUploadError();
   if((await client.query('SELECT 1 FROM audiobook_upload_group_parts WHERE session_id=$1',[sessionId])).rowCount!==0)throw new ResumableUploadError('conflict');
   const review=(await client.query<{status:'pending'|'approved_unpublished';kind:string;title:string}>('SELECT status,kind,title FROM resumable_upload_reviews WHERE session_id=$1 AND owner_profile_id=$2 FOR UPDATE',[sessionId,owner])).rows[0];if(!review)throw new ResumableUploadError();
   if(session.status==='approved_unpublished'&&review.status==='approved_unpublished')return {reviewId:session.id,state:'approved_unpublished'};
   if(session.status!=='pending_review'||review.status!=='pending'||!ownerProfile.rowCount||!session.assembly_reserved)throw new ResumableUploadError();
   await validate(mapped(session));
   await client.query("UPDATE resumable_upload_reviews SET status='approved_unpublished',approved_by=$2,approved_at=clock_timestamp() WHERE session_id=$1",[session.id,adminId]);
   await client.query("UPDATE resumable_upload_sessions SET status='approved_unpublished' WHERE id=$1",[session.id]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,'resumable_upload.approved','resumable_upload',$3,$4)",[randomUUID(),adminId,session.id,JSON.stringify({ownerId:owner,kind:review.kind,title:review.title})]);
   return {reviewId:session.id,state:'approved_unpublished'};
  });
 }
 /** Hint only: cleanupAbandoned repeats eligibility under the session lock. */
 async listAbandonedForCleanup(after:string|null,limit:number):Promise<string[]>{
  if((after!==null&&!validId(after))||!Number.isSafeInteger(limit)||limit<1||limit>101)throw new ResumableUploadError('invalid');
  const result=await this.database.query<{id:string}>(`SELECT s.id
   FROM resumable_upload_sessions s
   WHERE ($1::uuid IS NULL OR s.id>$1::uuid)
    AND ${isAbandonedSql}
   ORDER BY s.id LIMIT $2`,[after,limit]);
  return result.rows.map(row=>row.id);
 }

 /** Internal primitive: only a trusted, mount-pinned remover may be supplied.
  * Reservations remain held if removal fails or the DB transaction rolls back.
  * The remover must be idempotent and fsync deletion before returning. */
 async cleanupAbandoned(sessionId:string,remove:(sessionId:string,chunkCount:number,assemblyReserved:boolean)=>Promise<void>):Promise<boolean>{
  if(!validId(sessionId)||typeof remove!=='function')throw new ResumableUploadError('invalid');
  return this.tx(async client=>{
   const lookup=await client.query<{owner_profile_id:string}>('SELECT owner_profile_id FROM resumable_upload_sessions WHERE id=$1',[sessionId]);
   const owner=lookup.rows[0]?.owner_profile_id;if(!owner)return false;
   const global=await client.query('SELECT singleton FROM resumable_upload_budget WHERE singleton=true FOR UPDATE');if(!global.rowCount)throw new ResumableUploadError();
   const budget=await client.query('SELECT owner_profile_id FROM resumable_upload_owner_budget WHERE owner_profile_id=$1 FOR UPDATE',[owner]);if(!budget.rowCount)throw new ResumableUploadError();
   const result=await client.query<SessionRow & {abandoned:boolean}>(`SELECT s.*, (${isAbandonedSql}) AS abandoned FROM resumable_upload_sessions s WHERE s.id=$1 AND s.owner_profile_id=$2 FOR UPDATE`,[sessionId,owner]);
   const session=result.rows[0];if(!session||!session.abandoned)return false;
   await remove(session.id,session.chunk_count,session.assembly_reserved);
   await client.query('DELETE FROM resumable_upload_chunks WHERE session_id=$1',[session.id]);
   await client.query('DELETE FROM resumable_upload_sessions WHERE id=$1',[session.id]);
   const reserved=(BigInt(session.size_bytes)*(session.assembly_reserved?2n:1n)).toString();
   const a=await client.query('UPDATE resumable_upload_budget SET reserved_bytes=reserved_bytes-$1,sessions=sessions-1 WHERE singleton=true AND reserved_bytes>=$1 AND sessions>0',[reserved]);
   const b=await client.query('UPDATE resumable_upload_owner_budget SET reserved_bytes=reserved_bytes-$2,sessions=sessions-1 WHERE owner_profile_id=$1 AND reserved_bytes>=$2 AND sessions>0',[owner,reserved]);
   if(a.rowCount!==1||b.rowCount!==1)throw new ResumableUploadError();
   return true;
  });
 }
}
