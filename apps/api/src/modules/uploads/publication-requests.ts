import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';

type Kind='track'|'audiobook';
type Identity={kind:Kind;reviewId:string;requesterId:string;fingerprint:string};
type Row=Identity&{id:string;state:'requested'|'admitted'|'completed'|'denied';attemptId:string|null;catalogId:string|null};
type Decision={requestId:string;attemptId:string};
const columns='id,kind,review_id AS "reviewId",requester_id AS "requesterId",fingerprint,state,attempt_id AS "attemptId",catalog_id AS "catalogId"';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha=/^[a-f0-9]{64}$/;

export class PublicationRequestError extends Error {
 constructor(readonly code:'invalid'|'forbidden'|'conflict',message='Invalid publication request'){super(message);}
}

async function admin(client:PoolClient,profileId:string){
 return (await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[profileId])).rowCount===1;
}

async function approval(client:PoolClient,kind:Kind,id:string):Promise<string|null>{
 const result=await client.query<{sealed:string[]}>(kind==='track'?`
  SELECT ARRAY[s.owner_profile_id::text,r.approved_by::text,r.approved_at::text,s.content_sha256,r.title,r.metadata::text] AS sealed
  FROM resumable_upload_reviews r JOIN resumable_upload_sessions s ON s.id=r.session_id AND s.owner_profile_id=r.owner_profile_id
  WHERE s.id=$1 AND s.kind='track' AND r.kind='track' AND s.assembly_reserved
   AND s.status='approved_unpublished' AND r.status='approved_unpublished' AND r.approved_by IS NOT NULL
   AND s.received_bytes=s.size_bytes AND s.received_chunks=s.chunk_count
   AND NOT EXISTS(SELECT 1 FROM audiobook_upload_group_parts p WHERE p.session_id=s.id)
   AND NOT EXISTS(SELECT 1 FROM resumable_upload_publications p WHERE p.session_id=s.id)
  FOR SHARE OF r,s`:`
  SELECT ARRAY[g.owner_profile_id::text,r.actor_profile_id::text,r.decided_at::text,r.manifest_sha256] AS sealed
  FROM audiobook_upload_group_reviews r JOIN audiobook_upload_groups g
   ON g.id=r.group_id AND g.owner_profile_id=r.owner_profile_id AND g.manifest_sha256=r.manifest_sha256
  WHERE g.id=$1 AND r.decision='approved_unpublished'
   AND NOT EXISTS(SELECT 1 FROM audiobook_upload_group_catalog c WHERE c.group_id=g.id)
  FOR SHARE OF r,g`,[id]);
 // Stable across DB sessions and connection time zone settings.
 const sealed=result.rows[0]?.sealed;
 return sealed?createHash('sha256').update(JSON.stringify([kind,id,sealed])).digest('hex'):null;
}

/** Storage only. No HTTP route, executable, timer, or publisher registration. */
export class PublicationRequests {
 constructor(private readonly database:Pool){}
 private async transaction<T>(work:(client:PoolClient)=>Promise<T>){
  const client=await this.database.connect();let broken:Error|undefined;
  const onError=(error:Error)=>{broken=error;};client.on('error',onError);
  try{
   await client.query("BEGIN; SET LOCAL TIME ZONE 'UTC'");
   const result=await work(client);
   if(broken)throw broken;
   await client.query('COMMIT');
   return result;
  }catch(error){await client.query('ROLLBACK').catch(()=>{broken??=Error('Publication request transaction unavailable');});throw error;}
  finally{client.release(broken);client.off('error',onError);}
 }
 async status(actor:string,expectedProfile:string,id:string){
  this.validate(actor,expectedProfile,'track',id);
  return this.transaction(async client=>{
   if(!await admin(client,actor))throw new PublicationRequestError('forbidden','Publication requester is not an administrator');
   return (await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1 AND requester_id=$2`,[id,actor])).rows[0]??null;
  });
 }
 /** Internal worker readback. A matching live journal is only evidence, not
  * permission to replay or claim authorship of another operator's write. */
 async operatorState(id:string){
  if(!uuid.test(id))throw new PublicationRequestError('invalid');
  return this.transaction(async client=>{
   const row=(await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1`,[id])).rows[0];
   if(!row)return {state:'unknown' as const};
   if(row.state==='admitted'){
    const journal=await this.journal(client,row);
    return {state:'needs_reconciliation' as const,attemptId:row.attemptId!,journalObserved:Boolean(journal)};
   }
   if(row.state==='completed'){
    const journal=await this.journal(client,row);
    if(!journal||journal.id!==row.catalogId)return {state:'needs_reconciliation' as const,attemptId:row.attemptId!,journalObserved:Boolean(journal)};
    return {state:'completed' as const,catalogId:journal.id};
   }
   return {state:row.state};
  });
 }
 private async journal(client:PoolClient,row:Row){
  return (await client.query<{id:string}>(row.kind==='track'?
   'SELECT media_item_id AS id FROM resumable_upload_publications WHERE session_id=$1':
   'SELECT book_id AS id FROM audiobook_upload_group_catalog WHERE group_id=$1',[row.reviewId])).rows[0];
 }
 async approvedFingerprint(actor:string,expectedProfile:string,kind:Kind,reviewId:string){
  this.validate(actor,expectedProfile,kind,reviewId);
  return this.transaction(async client=>{
   if(!await admin(client,actor))throw new PublicationRequestError('forbidden','Publication requester is not an administrator');
   return approval(client,kind,reviewId);
  });
 }
 async request(input:Identity&{id:string;expectedProfile:string}){
  const {id,kind,reviewId,requesterId,expectedProfile,fingerprint}=input;
  this.validate(requesterId,expectedProfile,kind,reviewId);
  if(!uuid.test(id)||!sha.test(fingerprint))throw new PublicationRequestError('invalid');
  return this.transaction(async client=>{
   if(!await admin(client,requesterId))throw new PublicationRequestError('forbidden','Publication requester is not an administrator');
   const repeated=(await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1 FOR UPDATE`,[id])).rows[0];
   if(repeated)return this.match(repeated,input);
   if(await approval(client,kind,reviewId)!==fingerprint)throw new PublicationRequestError('conflict','Approved upload changed');
   const inserted=(await client.query<Row>(`INSERT INTO admin_publication_requests(id,kind,review_id,requester_id,fingerprint)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ${columns}`,[id,kind,reviewId,requesterId,fingerprint])).rows[0];
   if(inserted)return inserted;
   const raced=(await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1 FOR UPDATE`,[id])).rows[0];
   if(!raced)throw new PublicationRequestError('conflict','Another publication request is open');
   return this.match(raced,input);
  });
 }
 private validate(actor:string,expectedProfile:string,kind:Kind,reviewId:string){
  if(actor!==expectedProfile||!uuid.test(actor)||!uuid.test(reviewId)||(kind!=='track'&&kind!=='audiobook'))throw new PublicationRequestError('invalid','Invalid publication selection');
 }
 private match(row:Row,input:Identity){
  if(row.kind!==input.kind||row.reviewId!==input.reviewId||row.requesterId!==input.requesterId||row.fingerprint!==input.fingerprint)
   throw new PublicationRequestError('conflict','Publication request key was reused');
  return row;
 }
 /** Called explicitly by the future isolated worker, never by a polling publisher.
  * An admitted row is intentionally never picked up automatically after a crash. */
 async admit(requestId:string){
  if(!uuid.test(requestId))throw new PublicationRequestError('invalid');
  return this.transaction(async client=>{
   // The admin lock must be taken before locking this request (same order as request()).
   const owner=(await client.query<{requesterId:string}>('SELECT requester_id AS "requesterId" FROM admin_publication_requests WHERE id=$1',[requestId])).rows[0];
   if(!owner)return null;
   const stillAdmin=await admin(client,owner.requesterId);
   const row=(await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1 FOR UPDATE`,[requestId])).rows[0];
   if(!row||row.state!=='requested')return null;
   if(!stillAdmin||await approval(client,row.kind,row.reviewId)!==row.fingerprint){
    await client.query("UPDATE admin_publication_requests SET state='denied',finished_at=clock_timestamp() WHERE id=$1",[requestId]);
    return null;
   }
   const attemptId=randomUUID();
   await client.query("UPDATE admin_publication_requests SET state='admitted',attempt_id=$2,admitted_at=clock_timestamp() WHERE id=$1",[requestId,attemptId]);
   return {requestId,attemptId,kind:row.kind,reviewId:row.reviewId};
  });
 }
 /** Wrap the final catalog mutation, using the existing publisher transaction
  * client inside shared admission. Never invoke from a route or sweeper. */
 async withPublisherTransaction<T>(client:PoolClient,decision:Decision,kind:Kind,reviewId:string,publish:()=>Promise<T>){
  if(client.getTransactionStatus()!=='T')throw Error('Active publisher transaction required');
  const transactionId=async()=>(await client.query<{xid:string}>('SELECT pg_current_xact_id()::text AS xid')).rows[0]?.xid;
  const started=await transactionId();
  if(!started)throw Error('Active publisher transaction required');
  await this.authorizePublisherTransaction(client,decision,kind,reviewId);
  const result=await publish();
  if(client.getTransactionStatus()!=='T'||await transactionId()!==started)throw Error('Publisher transaction changed');
  const catalogId=await this.completeInPublisherTransaction(client,decision);
  return {result,catalogId};
 }
 /** Adapter must call this on the publisher's transaction client UNDER shared scan
  * admission, before reading/writing the catalog or using the approved selection. */
 async authorizePublisherTransaction(client:PoolClient,decision:Decision,kind:Kind,reviewId:string){
  if(client.getTransactionStatus()!=='T')throw Error('Active publisher transaction required');
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  const owner=(await client.query<{requesterId:string}>('SELECT requester_id AS "requesterId" FROM admin_publication_requests WHERE id=$1',[decision.requestId])).rows[0];
  if(!owner||!await admin(client,owner.requesterId))throw Error('Publication requester lost authority');
  const row=(await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1 FOR UPDATE`,[decision.requestId])).rows[0];
  if(!row||row.state!=='admitted'||row.attemptId!==decision.attemptId||row.kind!==kind||row.reviewId!==reviewId||
   await approval(client,kind,reviewId)!==row.fingerprint)throw Error('Publication approval no longer matches');
 }
 /** Adapter must complete on that SAME transaction after the operator inserts its
  * catalog journal. Caller-supplied media IDs cannot become durable receipts. */
 private async completeInPublisherTransaction(client:PoolClient,decision:Decision){
  const row=(await client.query<Row>(`SELECT ${columns} FROM admin_publication_requests WHERE id=$1 FOR UPDATE`,[decision.requestId])).rows[0];
  if(!row||row.attemptId!==decision.attemptId||row.state!=='admitted')throw Error('Publication attempt cannot be completed');
  const journal=await this.journal(client,row);
  if(!journal)throw Error('Publication catalog receipt is missing');
  await client.query("UPDATE admin_publication_requests SET state='completed',catalog_id=$2,finished_at=clock_timestamp() WHERE id=$1",[row.id,journal.id]);
  return journal.id;
 }
}
