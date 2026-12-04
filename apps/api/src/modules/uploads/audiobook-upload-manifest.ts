import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {ResumableSessionStore,type CreateUploadInput,type UploadSession} from './resumable-session-store.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_GROUPS_PER_OWNER=32;
const MAX_GROUP_PARTS=8; // Existing resumable owner session cap.
export class AudiobookManifestError extends Error {
 constructor(readonly code:'invalid'|'unavailable'|'conflict'|'incomplete'|'capacity'='unavailable'){super('Audiobook upload manifest unavailable');}
}
type Group={id:string;declared_parts:number;manifest_sha256:string|null};
type Review={decision:'approved_unpublished'|'rejected';manifest_sha256:string;owner_profile_id:string;actor_profile_id:string};
type Part={ordinal:number;session_id:string;content_sha256:string};
export interface SealedAudiobookManifest {
 id:string;declaredParts:number;manifestSha256:string;state:'sealed';
 parts:Array<{ordinal:number;sessionId:string;contentSha256:string}>;
}
const valid=(value:unknown):value is string=>typeof value==='string'&&uuid.test(value);

/** Internal manifest store. Caller supplies its authenticated profile, never
 * raw user ownership. Sealing validates private review records, not playback
 * or publication. A future publisher must check all files again atomically. */
export class AudiobookUploadManifestStore {
 constructor(private readonly database:Pool,private readonly sessions=new ResumableSessionStore(database)){}
 private async tx<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.database.connect();let broken:Error|undefined;
  const onError=(error:Error)=>{broken??=error;};
  client.on('error',onError);
  try{
   await client.query('BEGIN');
   const result=await work(client);
   if(broken)throw broken;
   await client.query('COMMIT');
   return result;
  }catch(error){
   await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});
   throw error;
  }finally{client.release(broken);client.off('error',onError);}
 }
 private async owner(client:PoolClient,ownerId:string,exclusive=false){
  const owner=await client.query("SELECT id FROM profiles WHERE id=$1 AND role IN ('member','admin') FOR "+(exclusive?'UPDATE':'KEY SHARE'),[ownerId]);
  if(owner.rowCount!==1)throw new AudiobookManifestError();
 }
 private async group(client:PoolClient,ownerId:string,id:string):Promise<Group>{
  await this.owner(client,ownerId);
  const group=(await client.query<Group>('SELECT id,declared_parts,manifest_sha256 FROM audiobook_upload_groups WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE',[id,ownerId])).rows[0];
  if(!group)throw new AudiobookManifestError();
  return group;
 }
 async declare(ownerId:string,declaredParts:number,requestId?:string):Promise<{id:string;declaredParts:number;state:'open'|'sealed'}>{
  if(!valid(ownerId)||!Number.isSafeInteger(declaredParts)||declaredParts<2||declaredParts>MAX_GROUP_PARTS||(requestId!==undefined&&!valid(requestId)))throw new AudiobookManifestError('invalid');
  let id:string=randomUUID();
  if(requestId){
   const bytes=createHash('sha256').update(`ezra:audiobook-group:v1:${ownerId.toLowerCase()}:${requestId.toLowerCase()}`).digest();
   bytes[6]=(bytes[6]!&15)|128;bytes[8]=(bytes[8]!&63)|128;
   const hex=bytes.subarray(0,16).toString('hex');
   id=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
  }
  return this.tx(async client=>{
   await this.owner(client,ownerId,true);
   const prior=(await client.query<Group>('SELECT id,declared_parts,manifest_sha256 FROM audiobook_upload_groups WHERE id=$1 AND owner_profile_id=$2',[id,ownerId])).rows[0];
   if(prior){
    if(prior.declared_parts!==declaredParts)throw new AudiobookManifestError('conflict');
    return {id,declaredParts,state:prior.manifest_sha256?'sealed':'open'};
   }
   const count=(await client.query<{count:number}>('SELECT count(*)::int AS count FROM audiobook_upload_groups WHERE owner_profile_id=$1',[ownerId])).rows[0]?.count;
   if(count===undefined||count>=MAX_GROUPS_PER_OWNER)throw new AudiobookManifestError('capacity');
   await client.query('INSERT INTO audiobook_upload_groups(id,owner_profile_id,declared_parts) VALUES($1,$2,$3)',[id,ownerId,declaredParts]);
   return {id,declaredParts,state:'open'};
  });
 }
 /** Reserve a brand-new audiobook member session and bind its exact ordinal
  * before the transaction commits and any chunk route can see the session. */
 async createPart(ownerId:string,id:string,ordinal:number,input:Omit<CreateUploadInput,'ownerId'|'kind'>):Promise<UploadSession>{
  if(!valid(ownerId)||!valid(id)||!Number.isSafeInteger(ordinal)||ordinal<1||ordinal>MAX_GROUP_PARTS||!valid(input?.requestId))throw new AudiobookManifestError('invalid');
  return this.tx(async client=>{
   const group=await this.group(client,ownerId,id);
   if(group.manifest_sha256)throw new AudiobookManifestError('conflict');
   if(ordinal>group.declared_parts)throw new AudiobookManifestError('invalid');
   const prior=(await client.query<Part>('SELECT ordinal,session_id,content_sha256 FROM audiobook_upload_group_parts WHERE group_id=$1 AND ordinal=$2',[id,ordinal])).rows[0];
   const session=await this.sessions.createInTransaction(client,{...input,ownerId,kind:'audiobook'},{existingSessionId:prior?.session_id??null});
   if(prior){
    if(prior.session_id!==session.id||prior.content_sha256!==session.contentHash)throw new AudiobookManifestError('conflict');
   }else await client.query('INSERT INTO audiobook_upload_group_parts(group_id,ordinal,session_id,content_sha256) VALUES($1,$2,$3,$4)',[id,ordinal,session.id,session.contentHash]);
   return session;
  });
 }
 async attach(ownerId:string,id:string,ordinal:number,sessionId:string):Promise<void>{
  if(!valid(ownerId)||!valid(id)||!valid(sessionId)||!Number.isSafeInteger(ordinal)||ordinal<1||ordinal>MAX_GROUP_PARTS)throw new AudiobookManifestError('invalid');
  await this.tx(async client=>{
   const group=await this.group(client,ownerId,id);
   if(group.manifest_sha256)throw new AudiobookManifestError('conflict');
   if(ordinal>group.declared_parts)throw new AudiobookManifestError('invalid');
   const session=(await client.query<{content_sha256:string}>(`SELECT content_sha256 FROM resumable_upload_sessions
    WHERE id=$1 AND owner_profile_id=$2 AND kind='audiobook' AND status IN ('receiving','pending_review') FOR SHARE`,[sessionId,ownerId])).rows[0];
   if(!session)throw new AudiobookManifestError();
   const inserted=await client.query(`INSERT INTO audiobook_upload_group_parts(group_id,ordinal,session_id,content_sha256)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[id,ordinal,sessionId,session.content_sha256]);
   if(inserted.rowCount===1)return;
   const existing=(await client.query<Part>('SELECT ordinal,session_id,content_sha256 FROM audiobook_upload_group_parts WHERE group_id=$1 AND ordinal=$2',[id,ordinal])).rows[0];
   if(existing?.session_id!==sessionId.toLowerCase()||existing.content_sha256!==session.content_sha256)throw new AudiobookManifestError('conflict');
  });
 }
 private async review(client:PoolClient,id:string){
  return (await client.query<Review>('SELECT decision,manifest_sha256,owner_profile_id,actor_profile_id FROM audiobook_upload_group_reviews WHERE group_id=$1',[id])).rows[0];
 }
 private async readComplete(client:PoolClient,group:Group,ownerId:string){
  const rows=(await client.query<Part>(`SELECT p.ordinal,p.session_id,p.content_sha256
    FROM audiobook_upload_group_parts p
    JOIN resumable_upload_sessions s ON s.id=p.session_id AND s.owner_profile_id=$2 AND s.kind='audiobook' AND s.content_sha256=p.content_sha256
    JOIN resumable_upload_reviews r ON r.session_id=s.id AND r.owner_profile_id=$2 AND r.kind='audiobook'
    WHERE p.group_id=$1 AND s.assembly_reserved AND s.received_bytes=s.size_bytes AND s.received_chunks=s.chunk_count
    AND s.status='pending_review' AND r.status='pending'
    ORDER BY p.ordinal FOR SHARE OF s,r`,[group.id,ownerId])).rows;
   if(rows.length!==group.declared_parts||rows.some((part,index)=>part.ordinal!==index+1))throw new AudiobookManifestError('incomplete');
   const parts=rows.map(part=>({ordinal:part.ordinal,sessionId:part.session_id,contentSha256:part.content_sha256}));
   const manifestSha256=createHash('sha256').update(JSON.stringify([1,group.id,ownerId.toLowerCase(),group.declared_parts,parts])).digest('hex');
  return {parts,manifestSha256};
 }
 /** A bounded FIFO queue of undecided, fully staged groups; never returns paths. */
 async listPending(adminId:string){
  if(!valid(adminId))throw new AudiobookManifestError('invalid');
  return this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[adminId]);
   if(actor.rowCount!==1)throw new AudiobookManifestError();
   const {rows}=await client.query<{id:string;manifestSha256:string;chapters:string[];chapterFiles:string[]}>(`
    SELECT g.id,g.manifest_sha256 AS "manifestSha256",array_agg(r.title ORDER BY p.ordinal) AS chapters,
      array_agg(s.filename ORDER BY p.ordinal) AS "chapterFiles"
    FROM audiobook_upload_groups g
    JOIN audiobook_upload_group_parts p ON p.group_id=g.id
    JOIN resumable_upload_sessions s ON s.id=p.session_id AND s.owner_profile_id=g.owner_profile_id
      AND s.kind='audiobook' AND s.content_sha256=p.content_sha256
    JOIN resumable_upload_reviews r ON r.session_id=s.id AND r.owner_profile_id=g.owner_profile_id AND r.kind='audiobook'
    WHERE g.sealed_at IS NOT NULL AND s.assembly_reserved AND s.status='pending_review' AND r.status='pending'
      AND s.received_bytes=s.size_bytes AND s.received_chunks=s.chunk_count
      AND NOT EXISTS (SELECT 1 FROM audiobook_upload_group_reviews d WHERE d.group_id=g.id)
    GROUP BY g.id HAVING count(*)=g.declared_parts AND min(p.ordinal)=1 AND max(p.ordinal)=g.declared_parts
    ORDER BY g.sealed_at,g.id LIMIT 21`);
   return {items:rows.slice(0,20),more:rows.length>20};
  });
 }
 /** One decision for the entire sealed group. Nothing updates individual
  * review status, moves files, or makes media playable. */
 async decide(adminId:string,id:string,input:{decision:'approve'|'reject';manifestSha256:string},validate:(session:UploadSession)=>Promise<void>){
  if(!valid(adminId)||!valid(id)||!input||!['approve','reject'].includes(input.decision)||!/^([a-f0-9]{64})$/.test(input.manifestSha256)||typeof validate!=='function')throw new AudiobookManifestError('invalid');
  return this.tx(async client=>{
   const actor=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[adminId]);
   if(actor.rowCount!==1)throw new AudiobookManifestError();
   const row=(await client.query<{owner_profile_id:string}>('SELECT owner_profile_id FROM audiobook_upload_groups WHERE id=$1',[id])).rows[0];
   if(!row)throw new AudiobookManifestError();
   const ownerId=row.owner_profile_id,group=await this.group(client,ownerId,id);
   if(group.manifest_sha256!==input.manifestSha256)throw new AudiobookManifestError('conflict');
   const {parts,manifestSha256}=await this.readComplete(client,group,ownerId);
   if(manifestSha256!==group.manifest_sha256)throw new AudiobookManifestError('conflict');
   const state=input.decision==='approve'?'approved_unpublished' as const:'rejected' as const;
   const result={id:group.id,state,manifestSha256};
   const prior=await this.review(client,id);
   if(prior){
    if(prior.decision!==state||prior.manifest_sha256!==manifestSha256||prior.owner_profile_id!==ownerId)throw new AudiobookManifestError('conflict');
    return result;
   }
   if(input.decision==='approve')for(const part of parts){
    const session=await this.sessions.getInTransaction(client,part.sessionId,ownerId);
    if(!session||session.kind!=='audiobook'||session.contentHash!==part.contentSha256||session.status!=='pending_review')throw new AudiobookManifestError('incomplete');
    await validate(session);
   }
   await client.query('INSERT INTO audiobook_upload_group_reviews(group_id,owner_profile_id,manifest_sha256,decision,actor_profile_id) VALUES($1,$2,$3,$4,$5)',[group.id,ownerId,manifestSha256,state,adminId]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,$3,'audiobook_upload_group',$4,$5)",[randomUUID(),adminId,`audiobook_upload_group.${state}`,group.id,JSON.stringify({ownerId,manifestSha256,parts:parts.length})]);
   return result;
  });
 }
 /** Called only under shared physical/DB admission. Lock and rederive the
  * approved, complete order; no part becomes available through this method. */
 async lockApprovedStagingPlan(client:PoolClient,id:string){
  if(!valid(id))throw new AudiobookManifestError('invalid');
  const row=(await client.query<{owner_profile_id:string}>('SELECT owner_profile_id FROM audiobook_upload_groups WHERE id=$1',[id])).rows[0];
  if(!row)throw new AudiobookManifestError();
  const ownerId=row.owner_profile_id,group=await this.group(client,ownerId,id);
  const {parts,manifestSha256}=await this.readComplete(client,group,ownerId);
  const review=await this.review(client,id);
  if(group.manifest_sha256!==manifestSha256||review?.decision!=='approved_unpublished'||review.manifest_sha256!==manifestSha256||review.owner_profile_id!==ownerId)throw new AudiobookManifestError('conflict');
  const sessions=[];
  for(const part of parts){
   const session=await this.sessions.getInTransaction(client,part.sessionId,ownerId);
   if(!session||session.kind!=='audiobook'||session.contentHash!==part.contentSha256||session.status!=='pending_review')throw new AudiobookManifestError('incomplete');
   const prepared=(await client.query<{title:string;metadata:unknown}>(`SELECT title,metadata FROM resumable_upload_reviews
    WHERE session_id=$1 AND owner_profile_id=$2 AND status='pending' FOR UPDATE`,[session.id,ownerId])).rows[0];
   if(!prepared)throw new AudiobookManifestError('incomplete');
   sessions.push({ordinal:part.ordinal,session,prepared});
  }
  return {groupId:group.id,manifestSha256,sessions,approvedBy:review.actor_profile_id};
 }
 async seal(ownerId:string,id:string):Promise<SealedAudiobookManifest>{
  if(!valid(ownerId)||!valid(id))throw new AudiobookManifestError('invalid');
  return this.tx(async client=>{
   const group=await this.group(client,ownerId,id);
   const prior=await this.review(client,id);
   if(prior?.decision==='rejected')throw new AudiobookManifestError('conflict');
   const {parts,manifestSha256}=await this.readComplete(client,group,ownerId);
   if(group.manifest_sha256===null){
    const updated=await client.query('UPDATE audiobook_upload_groups SET manifest_sha256=$2,sealed_at=clock_timestamp() WHERE id=$1 AND sealed_at IS NULL',[group.id,manifestSha256]);
    if(updated.rowCount!==1)throw new AudiobookManifestError('conflict');
   }else if(group.manifest_sha256!==manifestSha256)throw new AudiobookManifestError('conflict');
   return {id:group.id,declaredParts:group.declared_parts,state:'sealed',manifestSha256,parts};
  });
 }
}
