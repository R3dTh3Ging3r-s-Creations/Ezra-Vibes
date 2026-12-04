import {createHmac,timingSafeEqual} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Pool} from 'pg';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied,type AuthenticatedMember} from '../members/member-repository.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {oversizedExistingBookAuthority} from './oversized-existing-book-authority.js';
import {confirmSealedChild,previewSealedChild,type SealedChildCommand} from './oversized-review-confirmation.js';
import {AudiobookReviewDecisionError} from './review-service.js';
import {boundedOversizedReviewMemberLimit} from './oversized-review-limits.js';
import {closeOversizedExistingBookParent,type OversizedCloseRevision} from './oversized-review-closure.js';
import {continuationRelationAvailable} from './oversized-review-continuation.js';

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const ttl=120_000;
const prefix='/api/admin/audiobooks/oversized-reviews/:reviewId';
type Selection=Omit<SealedChildCommand,'previewDigest'|'childId'> & {revision:string};
type Ticket=[kind:'oversized-close-v1',profileId:string,reviewId:string,jobId:string,epoch:string,revision:string,expires:number];

export type OversizedReviewOperatorOptions={
 database:Pool;
 roots:ReadonlySet<string>;
 ticketSecret:Buffer;
 // Must re-check the current verified Members grant without calling profile
 // upsert or trying to take the same local profile lock from a second client.
 requireFreshGrant:(request:FastifyRequest,principal:AuthenticatedMember)=>Promise<void>;
};

/** Only a private hint for the existing detail page. The operator's signed
 * commands still revalidate the live lease/head, target, and selected facts. */
export function oversizedReviewOffer(options:Pick<OversizedReviewOperatorOptions,'database'|'roots'>){
 return async (reviewId:string,rootId:string,count:number):Promise<boolean>=>{
  if(!options.roots.has(rootId)||!Number.isSafeInteger(count)||count<=1000||count>boundedOversizedReviewMemberLimit)return false;
  try{
   return (await options.database.query<{available:boolean}>(`SELECT EXISTS(
    SELECT 1 FROM audiobook_group_reviews r
    JOIN audiobook_seal.root_head h ON h.root_id=r.root_id
    JOIN audiobook_seal.manifest m ON (m.root_id,m.job_id,m.epoch,m.review_id)=(h.root_id,h.job_id,h.epoch,r.id)
    JOIN audiobook_group_aliases a ON a.root_id=r.root_id
     AND a.group_key=encode(sha256(convert_to(r.group_keys->>0,'UTF8')),'hex')
    WHERE r.id=$1 AND r.root_id=$2 AND r.resolved_at IS NULL AND r.media_item_id IS NULL AND r.reason='large_folder'
     AND CASE WHEN jsonb_typeof(r.group_keys)='array' THEN jsonb_array_length(r.group_keys)=1 ELSE false END
     AND left(r.group_keys->>0,7)='folder:' AND octet_length(r.group_keys::text)<=4096 AND m.member_count=$3
     AND EXISTS (
      SELECT 1 FROM audiobook_seal.child c
      WHERE (c.root_id,c.job_id,c.epoch,c.review_id,c.revision)=(m.root_id,m.job_id,m.epoch,m.review_id,m.revision)
      HAVING sum(c.member_count)=m.member_count AND count(c.required_book_id)=1
       AND count(*) FILTER (WHERE c.required_book_id=a.book_id)=1)
   ) AS available`,[reviewId,rootId,count])).rows[0]?.available===true;
  }catch{
   // The normal grouping page remains usable if the optional draft schema
   // is absent or this stronger read isn't currently available.
   return false;
  }
 };
}

/** Intentionally unregistered by production startup. The owner action is
 * explicit and versioned; a successful close is never replayed as a write. */
export function registerOversizedReviewDraftRoutes(app:FastifyInstance,options:OversizedReviewOperatorOptions){
 if(options.ticketSecret.length<32)throw new Error('Missing oversized review capability signer');
 const secret=Buffer.from(options.ticketSecret);
 const signature=(body:string)=>createHmac('sha256',secret).update(body,'ascii').digest();
 function makeTicket(actor:string,review:string,current:OversizedCloseRevision){
  const payload:Ticket=['oversized-close-v1',actor,review,current.jobId,current.epoch,current.revision,Date.now()+ttl];
  const body=Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body+'.'+signature(body).toString('base64url');
 }
 function readTicket(ticket:unknown,actor:string,review:string,revision:string):OversizedCloseRevision|null{
  if(typeof ticket!=='string'||ticket.length>768||!/^[-\w]+\.[-\w]{43}$/.test(ticket))return null;
  const [body,tag]=ticket.split('.') as [string,string];
  const bytes=Buffer.from(tag,'base64url');
  if(bytes.length!==32||bytes.toString('base64url')!==tag||!timingSafeEqual(bytes,signature(body)))return null;
  try{
   const t:unknown=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));
   if(!Array.isArray(t)||t.length!==7||t[0]!=='oversized-close-v1'||t[1]!==actor||t[2]!==review||
    typeof t[3]!=='string'||!uuid.test(t[3])||typeof t[4]!=='string'||!/^\d{1,16}$/.test(t[4])||
    t[5]!==revision||typeof t[6]!=='number'||!Number.isSafeInteger(t[6])||t[6]<=Date.now())return null;
   return {jobId:t[3],epoch:t[4],revision};
  }catch{return null;}
 }

 function selection(input:unknown,confirm:boolean):Selection|null{
  if(!input||typeof input!=='object'||Array.isArray(input))return null;
  const body=input as Record<string,unknown>;
  const keys=confirm?'previewDigest,requestId,revision,sourceIds,targetBookId,ticket':'requestId,revision,sourceIds,targetBookId';
  if(Object.keys(body).sort().join()!==keys||typeof body.revision!=='string'||!digest.test(body.revision)||
   typeof body.requestId!=='string'||!uuid.test(body.requestId)||typeof body.targetBookId!=='string'||!uuid.test(body.targetBookId)||
   !Array.isArray(body.sourceIds)||body.sourceIds.length<1||body.sourceIds.length>25||
   !body.sourceIds.every(id=>typeof id==='string'&&uuid.test(id))||new Set(body.sourceIds).size!==body.sourceIds.length)return null;
  return {revision:body.revision,requestId:body.requestId,targetBookId:body.targetBookId,sourceIds:body.sourceIds};
 }
 function selectionSignature(actor:string,review:string,childId:string,input:Selection,previewDigest:string,expires:string){
  const binding=['oversized-child-v1',actor,review,childId,input.revision,input.requestId,input.targetBookId,input.sourceIds,previewDigest,expires];
  return signature(Buffer.from(JSON.stringify(binding)).toString('base64url'));
 }
 function makeSelectionTicket(actor:string,review:string,childId:string,input:Selection,previewDigest:string){
  const expires=String(Date.now()+ttl);
  return expires+'.'+selectionSignature(actor,review,childId,input,previewDigest,expires).toString('base64url');
 }
 function checkSelectionTicket(ticket:unknown,actor:string,review:string,childId:string,input:Selection,previewDigest:string){
  if(typeof ticket!=='string'||!/^\d{1,16}\.[-\w]{43}$/.test(ticket))return false;
  const [expires,tag]=ticket.split('.') as [string,string];
  if(!Number.isSafeInteger(Number(expires))||Number(expires)<=Date.now())return false;
  const bytes=Buffer.from(tag,'base64url');
  return bytes.length===32&&bytes.toString('base64url')===tag&&timingSafeEqual(bytes,selectionSignature(actor,review,childId,input,previewDigest,expires));
 }
 function authorityFor(request:FastifyRequest,principal:AuthenticatedMember){
  return oversizedExistingBookAuthority({
   roots:options.roots,
   requireCurrentMembersGrant:async actor=>{
    if(actor!==principal.profileId)throw new AppGrantDenied();
    await options.requireFreshGrant(request,principal);
   }
  });
 }

 app.register(async routes=>{
  routes.addHook('onRequest',async(_request,reply)=>{reply.header('Cache-Control','private, no-store');});
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)
    return reply.code(error.statusCode).send({error:'Access denied'});
   const code=error as {code?:string;statusCode?:number;message?:string}|null;
   const message=code?.message??'';
   if(code?.statusCode===400||code?.statusCode===413)return reply.code(code.statusCode).send({error:'Invalid oversized review request'});
   if(code?.code==='57014'||message==='Query read timeout'||message.includes('budget hit'))
    return reply.code(503).send({code:'REVIEW_TIMEOUT',error:'Oversized review did not finish. Refresh before retrying.'});
   if(error instanceof AudiobookReviewDecisionError||message.startsWith('Oversized')||
    ['Stale oversized parent','Stale oversized child','Stale oversized preview','Incomplete oversized partition','Wrong oversized book target'].includes(message))
    return reply.code(409).send({code:'REVIEW_CHANGED',error:'Oversized review changed or is not ready. Refresh before retrying.'});
   return reply.code(503).send({error:'Oversized review is unavailable'});
  });
  async function admin(request:FastifyRequest){
   return app.authorization.requireAdmin(request);
  }

  // Discover exact IDs for the signed preview without exporting a complete
  // scan or treating a display row as approval. Revalidation stays on write.
  routes.get<{Params:{reviewId:string};Querystring:{revision?:string;child?:string;after?:string}}>(prefix,async(request,reply)=>{
   const principal=await admin(request);
   if(!requireExpectedMusicProfile(request,reply,principal.profileId))return reply;
   const {reviewId}=request.params,{revision,child,after}=request.query;
   if(!uuid.test(reviewId)||Object.keys(request.query).some(key=>!['revision','child','after'].includes(key))||
    (revision!==undefined&&(typeof revision!=='string'||!digest.test(revision)))||
    (child!==undefined&&(typeof child!=='string'||!uuid.test(child)))||
    (after!==undefined&&(typeof after!=='string'||!uuid.test(after)))||
    ((child!==undefined||after!==undefined)&&revision===undefined))
    return reply.code(400).send({error:'Invalid oversized review request'});
   await options.requireFreshGrant(request,principal);
   const currentSql=`SELECT m.root_id,m.job_id,m.epoch,m.review_id,m.revision,m.member_count
    FROM audiobook_group_reviews r JOIN audiobook_seal.root_head h ON h.root_id=r.root_id
    JOIN audiobook_seal.manifest m ON (m.root_id,m.job_id,m.epoch,m.review_id)=(h.root_id,h.job_id,h.epoch,r.id)
    WHERE r.id=$1 AND r.reason='large_folder' AND r.media_item_id IS NULL AND r.resolved_at IS NULL
     AND ($2::text IS NULL OR m.revision=$2) AND m.root_id=ANY($3::text[])`;
   const args=[reviewId,revision??null,[...options.roots],after??null];
   if(child===undefined){
    const rows=(await options.database.query<{revision:string;memberCount:number;id:string|null;size:number|null;requiredBookId:string|null}>(`
     SELECT m.revision,m.member_count AS "memberCount",c.child_id AS id,c.member_count AS size,c.required_book_id AS "requiredBookId"
     FROM (${currentSql}) m LEFT JOIN LATERAL (
      SELECT child_id,member_count,required_book_id FROM audiobook_seal.child c
      WHERE (c.root_id,c.job_id,c.epoch,c.review_id,c.revision)=(m.root_id,m.job_id,m.epoch,m.review_id,m.revision)
       AND ($4::uuid IS NULL OR c.child_id>$4)
      ORDER BY c.child_id LIMIT 26) c ON TRUE ORDER BY c.child_id`,args)).rows;
    const first=rows[0];
    if(!first)throw new Error('Stale oversized parent');
    const children=rows.slice(0,25).flatMap(row=>row.id?[{id:row.id,memberCount:row.size,requiredBookId:row.requiredBookId}]:[]);
    return {revision:first.revision,memberCount:first.memberCount,children,nextAfter:rows.length>25?children.at(-1)!.id:null};
   }
   const inheritedConfirmed=await continuationRelationAvailable(options.database)?`OR EXISTS(
    SELECT 1 FROM audiobook_seal.continuation inherited WHERE
     (inherited.root_id,inherited.job_id,inherited.epoch,inherited.review_id,inherited.source_id)=
     (cm.root_id,cm.job_id,cm.epoch,cm.review_id,cm.source_id))`:'';
   const rows=(await options.database.query<{revision:string;requiredBookId:string|null;id:string|null;title:string|null;fileName:string|null;confirmed:boolean}>(`
    SELECT m.revision,c.required_book_id AS "requiredBookId",s.source_id AS id,s.title,s."fileName",s.confirmed
    FROM (${currentSql}) m JOIN audiobook_seal.child c ON
     (c.root_id,c.job_id,c.epoch,c.review_id,c.revision)=(m.root_id,m.job_id,m.epoch,m.review_id,m.revision) AND c.child_id=$5
    LEFT JOIN LATERAL (
     SELECT cm.source_id,left(mi.title,200) AS title,left(split_part(sf.relative_path,'/',-1),200) AS "fileName",
      (cs.source_id IS NOT NULL ${inheritedConfirmed}) AS confirmed
     FROM audiobook_seal.child_member cm
     JOIN audiobook_seal.member sm ON (sm.root_id,sm.job_id,sm.epoch,sm.review_id,sm.source_id)=(cm.root_id,cm.job_id,cm.epoch,cm.review_id,cm.source_id)
     LEFT JOIN media_items mi ON mi.id=sm.media_id
     LEFT JOIN source_files sf ON (sf.id,sf.root_id,sf.media_item_id,sf.content_hash)=(sm.source_id,sm.root_id,sm.media_id,sm.content_hash) AND sf.present
     LEFT JOIN audiobook_seal.confirmed_source cs ON (cs.child_id,cs.source_id)=(cm.child_id,cm.source_id)
     WHERE cm.child_id=c.child_id AND ($4::uuid IS NULL OR cm.source_id>$4)
     ORDER BY cm.source_id LIMIT 26) s ON TRUE ORDER BY s.source_id`,[...args,child])).rows;
   const first=rows[0];
   if(!first)throw new Error('Stale oversized child');
   const sources=rows.slice(0,25).flatMap(row=>row.id?[{id:row.id,title:row.title,fileName:row.fileName,confirmed:row.confirmed}]:[]);
   return {revision:first.revision,childId:child,requiredBookId:first.requiredBookId,sources,nextAfter:rows.length>25?sources.at(-1)!.id:null};
  });

  routes.post<{Params:{reviewId:string}}>(prefix+'/close-preview',{bodyLimit:4096},async(request,reply)=>{
   const principal=await admin(request);
   if(!requireExpectedMusicProfile(request,reply,principal.profileId))return reply;
   const review=request.params.reviewId;
   if(!uuid.test(review)||Object.keys(request.query as object).length||request.body!==undefined)
    return reply.code(400).send({error:'Invalid oversized review request'});
   await options.requireFreshGrant(request,principal);
   const current=(await options.database.query<OversizedCloseRevision & {root:string}>(`
    SELECT m.root_id AS root,m.job_id AS "jobId",m.epoch::text AS epoch,m.revision
    FROM audiobook_group_reviews r JOIN audiobook_seal.root_head h ON h.root_id=r.root_id
    JOIN audiobook_seal.manifest m ON (m.root_id,m.job_id,m.epoch,m.review_id)=(h.root_id,h.job_id,h.epoch,r.id)
    WHERE r.id=$1 AND r.reason='large_folder' AND r.media_item_id IS NULL AND r.resolved_at IS NULL`,[review])).rows[0];
   if(!current||!options.roots.has(current.root))throw new Error('Stale oversized parent');
   return {revision:current.revision,ticket:makeTicket(principal.profileId,review,current)};
  });

  routes.post<{Params:{reviewId:string};Body:{revision?:unknown;ticket?:unknown}}>(prefix+'/close',{bodyLimit:4096},async(request,reply)=>{
   const principal=await admin(request);
   if(!requireExpectedMusicProfile(request,reply,principal.profileId))return reply;
   const review=request.params.reviewId,body=request.body;
   if(!uuid.test(review)||Object.keys(request.query as object).length||!body||Array.isArray(body)||
    Object.keys(body).sort().join()!=='revision,ticket'||typeof body.revision!=='string'||!digest.test(body.revision))
    return reply.code(400).send({error:'Invalid oversized review request'});
   const expected=readTicket(body.ticket,principal.profileId,review,body.revision);
   if(!expected)throw new Error('Stale oversized parent');
   return closeOversizedExistingBookParent(options.database,authorityFor(request,principal),principal.profileId,review,expected);
  });
  const childPrefix=prefix+'/children/:childId';
  routes.post<{Params:{reviewId:string;childId:string};Body:unknown}>(childPrefix+'/preview',{bodyLimit:4096},async(request,reply)=>{
   const principal=await admin(request);
   if(!requireExpectedMusicProfile(request,reply,principal.profileId))return reply;
   const {reviewId,childId}=request.params;
   const selected=selection(request.body,false);
   if(!uuid.test(reviewId)||!uuid.test(childId)||Object.keys(request.query as object).length||!selected)
    return reply.code(400).send({error:'Invalid oversized review request'});
   const {revision,...command}=selected;
   const preview=await previewSealedChild(options.database,authorityFor(request,principal),principal.profileId,{...command,childId},{reviewId,revision});
   return {...preview,revision,requestId:selected.requestId,targetBookId:selected.targetBookId,
    ticket:makeSelectionTicket(principal.profileId,reviewId,childId,selected,preview.previewDigest)};
  });
  routes.post<{Params:{reviewId:string;childId:string};Body:{previewDigest?:unknown;ticket?:unknown}}>(childPrefix+'/confirm',{bodyLimit:4096},async(request,reply)=>{
   const principal=await admin(request);
   if(!requireExpectedMusicProfile(request,reply,principal.profileId))return reply;
   const {reviewId,childId}=request.params,body=request.body;
   const selected=selection(body,true);
   if(!uuid.test(reviewId)||!uuid.test(childId)||Object.keys(request.query as object).length||!selected||
    typeof body.previewDigest!=='string'||!digest.test(body.previewDigest))
    return reply.code(400).send({error:'Invalid oversized review request'});
   if(!checkSelectionTicket(body.ticket,principal.profileId,reviewId,childId,selected,body.previewDigest))
    throw new Error('Stale oversized preview');
   const {revision,...command}=selected;
   return confirmSealedChild(options.database,authorityFor(request,principal),principal.profileId,
    {...command,childId,previewDigest:body.previewDigest},{reviewId,revision});
  });

 });
}
