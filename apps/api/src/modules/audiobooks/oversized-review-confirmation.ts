import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {inOversizedReviewTransaction} from './oversized-review-transaction.js';
import {continuationRelationAvailable} from './oversized-review-continuation.js';

type Binding={rootId:string;jobId:string;epoch:string;reviewId:string;revision:string;childId:string;digest:string;requiredBookId:string|null};
export type SealedChildCommand={childId:string;requestId:string;targetBookId:string;sourceIds:readonly string[];previewDigest:string};
type Expected={reviewId:string;revision:string};
type Evidence={sourceId:string;mediaId:string;geometryDigest:string};
const sha=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** Unwired service seam. Authorization must come from trusted server members
 * context and consult current grants in this transaction; actor is never
 * sourced from the request. Adapter must revalidate current scope, owner and
 * selected geometry, and use the existing exact chapter operation with the
 * supplied client. No callback may commit/acquire a different connection. */
export interface SealedChildAuthority {
 authorizeAdmin(client:PoolClient,actorId:string,rootId:string):Promise<void>;
 revalidateCurrentSelection(client:PoolClient,child:Binding,input:SealedChildCommand):Promise<readonly Evidence[]>;
 applyExactSelection(client:PoolClient,child:Binding,input:SealedChildCommand,actorId:string,evidence:readonly Evidence[]):Promise<void>;
}

export function sealedChildSelectionDigest(child:Binding,targetBookId:string,evidence:readonly Evidence[]):string{
 return createHash('sha256').update(JSON.stringify(['audiobook-sealed-child-selection-v1',child.rootId,child.jobId,child.epoch,
  child.reviewId,child.revision,child.childId,child.digest,targetBookId,evidence.map(e=>[e.sourceId,e.mediaId,e.geometryDigest])])).digest('hex');
}

function validateCommand(actorId:string,input:SealedChildCommand){
 if(![actorId,input.childId,input.requestId,input.targetBookId,...input.sourceIds].every(i=>uuid.test(i))||
  !sha.test(input.previewDigest)||input.sourceIds.length<1||input.sourceIds.length>25||new Set(input.sourceIds).size!==input.sourceIds.length)
  throw new Error('Invalid oversized selection');
}

async function requireCurrentChild(client:PoolClient,authority:SealedChildAuthority,actorId:string,
 input:SealedChildCommand,expected?:Expected){
  const child=(await client.query<Binding>(`SELECT c.root_id AS "rootId",c.job_id AS "jobId",c.epoch::text AS epoch,
    c.review_id AS "reviewId",c.revision,c.child_id AS "childId",c.digest,c.required_book_id AS "requiredBookId"
   FROM audiobook_seal.child c JOIN audiobook_seal.root_head h USING(root_id,job_id,epoch)
   JOIN audiobook_group_reviews r ON r.id=c.review_id AND r.root_id=c.root_id AND r.resolved_at IS NULL
   WHERE c.child_id=$1`,[input.childId])).rows[0];
  if(!child||expected&&(child.reviewId!==expected.reviewId||child.revision!==expected.revision))
   throw new Error('Stale oversized child');
  await authority.authorizeAdmin(client,actorId,child.rootId);
  const complete=(await client.query<{ok:boolean}>(`SELECT m.member_count=(SELECT count(*) FROM audiobook_seal.child_member cm
      WHERE (cm.root_id,cm.job_id,cm.epoch,cm.review_id)=(m.root_id,m.job_id,m.epoch,m.review_id)) AS ok
    FROM audiobook_seal.manifest m WHERE m.root_id=$1 AND m.job_id=$2 AND m.epoch=$3 AND m.review_id=$4 AND m.revision=$5`,
   [child.rootId,child.jobId,child.epoch,child.reviewId,child.revision])).rows[0]?.ok;
  if(complete!==true)throw new Error('Incomplete oversized partition');
  if(child.requiredBookId&&child.requiredBookId!==input.targetBookId)throw new Error('Wrong oversized book target');
  return child;
}

async function currentEvidence(client:PoolClient,authority:SealedChildAuthority,child:Binding,input:SealedChildCommand){
  const selected=await client.query<{sourceId:string;mediaId:string}>(`
   SELECT cm.source_id AS "sourceId",m.media_id AS "mediaId"
   FROM audiobook_seal.child_member cm JOIN audiobook_seal.member m USING(root_id,job_id,epoch,review_id,source_id)
   WHERE cm.child_id=$1 AND cm.source_id=ANY($2::uuid[])`,[input.childId,input.sourceIds]);
  const identities=new Map(selected.rows.map(row=>[row.sourceId,row.mediaId]));
  if(identities.size!==input.sourceIds.length)throw new Error('Oversized selection crosses child scope');
  if(await continuationRelationAvailable(client)&& (await client.query(`SELECT source_id FROM audiobook_seal.continuation
   WHERE (root_id,job_id,epoch,review_id)=($1,$2,$3,$4) AND source_id=ANY($5::uuid[]) LIMIT 1`,
  [child.rootId,child.jobId,child.epoch,child.reviewId,input.sourceIds])).rowCount)
   throw new Error('Oversized source already continued');
  const evidence=await authority.revalidateCurrentSelection(client,child,input);
  if(evidence.length!==input.sourceIds.length||evidence.some((row,index)=>row.sourceId!==input.sourceIds[index]||
    identities.get(row.sourceId)!==row.mediaId||!sha.test(row.geometryDigest)))throw new Error('Stale oversized preview');
  return evidence;
}

export async function previewSealedChild(database:Pool,authority:SealedChildAuthority,actorId:string,
 input:Omit<SealedChildCommand,'previewDigest'>,expected:Expected){
 const command={...input,previewDigest:'0'.repeat(64)};
 validateCommand(actorId,command);
 return inOversizedReviewTransaction(database,'preview',async client=>{
  const child=await requireCurrentChild(client,authority,actorId,command,expected);
  const evidence=await currentEvidence(client,authority,child,command);
  return {previewDigest:sealedChildSelectionDigest(child,command.targetBookId,evidence),
   sources:evidence.map(({sourceId,mediaId})=>({sourceId,mediaId}))};
 });
}

export async function confirmSealedChild(database:Pool,authority:SealedChildAuthority,actorId:string,input:SealedChildCommand,expected?:Expected){
 validateCommand(actorId,input);
 return inOversizedReviewTransaction(database,'mutate',async client=>{
  const child=await requireCurrentChild(client,authority,actorId,input,expected);
  const prior=(await client.query<{actor:string;target:string;digest:string;ids:string[]}>(`
   SELECT c.actor_id AS actor,c.target_book_id AS target,c.selection_digest AS digest,
    ARRAY(SELECT s.source_id FROM audiobook_seal.confirmed_source s
          WHERE s.child_id=c.child_id AND s.request_id=c.request_id ORDER BY s.ordinal) AS ids
   FROM audiobook_seal.confirmation c WHERE c.child_id=$1 AND c.request_id=$2`,[input.childId,input.requestId])).rows[0];
  if(prior){
   if(prior.actor!==actorId||prior.target!==input.targetBookId||prior.digest!==input.previewDigest||
      JSON.stringify(prior.ids)!==JSON.stringify(input.sourceIds))throw new Error('Oversized confirmation conflict');
   return {replayed:true};
  }
  const evidence=await currentEvidence(client,authority,child,input);
  if(sealedChildSelectionDigest(child,input.targetBookId,evidence)!==input.previewDigest)
   throw new Error('Stale oversized preview');
  await client.query(`INSERT INTO audiobook_seal.confirmed_source(child_id,request_id,source_id,ordinal)
   SELECT $1,$2,source_id,ordinal::int FROM unnest($3::uuid[]) WITH ORDINALITY AS input(source_id,ordinal)`,
   [input.childId,input.requestId,input.sourceIds]);
  await authority.applyExactSelection(client,child,input,actorId,evidence);
  await client.query(`INSERT INTO audiobook_seal.confirmation(child_id,request_id,actor_id,target_book_id,selection_count,selection_digest)
   VALUES($1,$2,$3,$4,$5,$6)`,[input.childId,input.requestId,actorId,input.targetBookId,input.sourceIds.length,input.previewDigest]);
  return {replayed:false};
 });
}
