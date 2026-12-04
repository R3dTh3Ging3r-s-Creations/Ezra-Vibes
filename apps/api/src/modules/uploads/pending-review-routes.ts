import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {PendingReviewQueueError,type PendingReviewQueue} from './pending-review-queue.js';
import {ResumableUploadError} from './resumable-session-store.js';
export interface PendingReviewDecisions {
 approve(sessionId:string,adminId:string):Promise<{reviewId:string;state:'approved_unpublished'}>;
 reject(sessionId:string,adminId:string):Promise<void>;
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Approval records private intent; no review route can publish. */
export function registerPendingReviewRoutes(app:FastifyInstance,queue?:Pick<PendingReviewQueue,'list'>,decisions?:PendingReviewDecisions,publication?:Pick<PendingReviewQueue,'listApprovedPublications'>){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request),expected=request.headers['x-expected-profile-id'];if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});owners.set(request,admin.profileId);});
  routes.setErrorHandler((error,_request,reply)=>{if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});if(error instanceof ResumableUploadError&&error.code==='invalid')return reply.code(400).send({error:'Invalid pending upload request'});if(error instanceof ResumableUploadError&&error.code==='conflict')return reply.code(409).send({error:'Upload decision unavailable'});if(error instanceof PendingReviewQueueError)return reply.code(error.code==='invalid'?400:error.code==='forbidden'?403:503).send({error:'Pending uploads unavailable'});return reply.code(503).send({error:'Pending uploads unavailable'});});
  routes.get('/api/admin/uploads/pending',async request=>{
   const q=request.query as Record<string,unknown>;if(!q||Object.keys(q).some(key=>!['limit','cursor'].includes(key))||q.limit!==undefined&&(typeof q.limit!=='string'||!/^([1-9]|[1-9][0-9]|100)$/.test(q.limit))||q.cursor!==undefined&&(typeof q.cursor!=='string'||!uuid.test(q.cursor)))throw new PendingReviewQueueError('invalid');
   if(!queue)throw new PendingReviewQueueError();const result=await queue.list(owners.get(request)!,{limit:q.limit===undefined?20:Number(q.limit),...(q.cursor?{cursor:q.cursor as string}:{})});
   return {...result,decisionsEnabled:Boolean(decisions)};
  });
  if(publication)routes.get('/api/admin/uploads/approved-for-publication',async request=>{
   const q=request.query as Record<string,unknown>;
   if(!q||Object.keys(q).some(key=>!['kind','limit','cursor'].includes(key))||(q.kind!=='track'&&q.kind!=='audiobook')||
     q.limit!==undefined&&(typeof q.limit!=='string'||!/^([1-9]|[1-9][0-9]|100)$/.test(q.limit))||
     q.cursor!==undefined&&(typeof q.cursor!=='string'||!uuid.test(q.cursor)))throw new PendingReviewQueueError('invalid');
   return publication.listApprovedPublications(owners.get(request)!,{kind:q.kind,limit:q.limit===undefined?20:Number(q.limit),...(q.cursor?{cursor:q.cursor as string}:{})});
  });
  if(decisions){
   for(const decision of ['approve','reject'] as const)routes.post<{Params:{id:string}}>(`/api/admin/uploads/pending/:id/${decision}`,async(request,reply)=>{
    const {id}=request.params;
    if(!uuid.test(id)||Object.keys(request.query as object).length||request.body!==undefined)throw new PendingReviewQueueError('invalid');
    const actor=owners.get(request)!;
    if(decision==='approve')return decisions.approve(id,actor);
    await decisions.reject(id,actor);
    return reply.code(204).send();
   });
  }
 });
}
