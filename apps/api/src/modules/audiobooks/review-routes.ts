import type {FastifyInstance} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {sourcePreviewLimit,AudiobookReviewDecisionError,AudiobookReviewInputError,type AudiobookReviewService,type AudiobookReviewDecision} from './review-service.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Admin-only review evidence and explicit source assignment. */
export function registerAudiobookReviewRoutes(app:FastifyInstance,service?:AudiobookReviewService,requireProfile=false,oversizedOffer?:(id:string,root:string,count:number)=>Promise<boolean>){
 app.register(async routes=>{
  const bound=new WeakMap<object,string>();
  routes.addHook('onRequest',async(request,reply)=>{reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request);if(requireProfile&&request.routeOptions.url==='/api/admin/audiobooks/reviews/:reviewId/assign'){if(!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;bound.set(request,admin.profileId);}});
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof AudiobookReviewInputError)return reply.code(400).send({error:'Invalid review request'});
   if(error instanceof AudiobookReviewDecisionError){
    const status=['REVIEW_UNAVAILABLE','BOOK_UNAVAILABLE'].includes(error.code)?404:409;
    return reply.code(status).send({code:error.code,error:status===404?'Review or book unavailable':'Review changed or cannot be assigned; refresh and try again'});
   }
   return reply.code(503).send({error:'Audiobook reviews are temporarily unavailable'});
  });
  routes.get<{Querystring:{limit?:string;cursor?:string}}>('/api/admin/audiobooks/reviews',async request=>{
   const query=request.query;
   if(Object.keys(query).some(k=>!['limit','cursor'].includes(k))||query.limit!==undefined&&(typeof query.limit!=='string'||!/^\d{1,2}$/.test(query.limit))||query.cursor!==undefined&&(typeof query.cursor!=='string'||query.cursor.length>512))throw new AudiobookReviewInputError();
   const limit=query.limit===undefined?10:Number(query.limit);if(limit<1||limit>25)throw new AudiobookReviewInputError();
   if(!service)throw Error('UNAVAILABLE');
   return service.list({limit,cursor:query.cursor});
  });
  routes.get<{Params:{reviewId:string};Querystring:{sourceOffset?:string;revision?:string}}>('/api/admin/audiobooks/reviews/:reviewId',async(request,reply)=>{
   const {sourceOffset,revision}=request.query;
   if(Object.keys(request.query).some(key=>key!=='sourceOffset'&&key!=='revision')||
    (sourceOffset===undefined)!==(revision===undefined)||sourceOffset!==undefined&&
     (typeof sourceOffset!=='string'||!/^\d{1,3}$/.test(sourceOffset)||typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision)))throw new AudiobookReviewInputError();
   if(!uuid.test(request.params.reviewId))return reply.code(404).send({error:'Review unavailable'});
   if(!service)throw Error('UNAVAILABLE');
   const reviewId=request.params.reviewId;
   const item=sourceOffset===undefined?await service.get(reviewId):await service.get(reviewId,{offset:Number(sourceOffset),revision:revision!});if(!item)return reply.code(404).send({error:'Review unavailable'});
   const offer=sourceOffset===undefined&&!item.sourceMatchingPartial&&item.reason==='large_folder'&&item.sourceCount>sourcePreviewLimit&&
    await oversizedOffer?.(item.id,item.rootId,item.sourceCount);
   return offer?{...item,oversizedOperatorAvailable:true}:item;
  });
  routes.post<{Params:{reviewId:string};Body:unknown}>('/api/admin/audiobooks/reviews/:reviewId/grouping-preview',async(request,reply)=>{
   if(Object.keys(request.query as object).length)throw new AudiobookReviewInputError();
   if(!uuid.test(request.params.reviewId))return reply.code(404).send({error:'Review unavailable'});
   if(!service)throw Error('UNAVAILABLE');
   const admin=await app.authorization.requireAdmin(request);
   if(!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;
   return service.preview(request.params.reviewId,request.body);
  });
  routes.post<{Params:{reviewId:string};Body:AudiobookReviewDecision}>('/api/admin/audiobooks/reviews/:reviewId/assign',async(request,reply)=>{
   if(Object.keys(request.query as object).length)throw new AudiobookReviewInputError();
   if(!uuid.test(request.params.reviewId))return reply.code(404).send({error:'Review unavailable'});
   if(!service)throw Error('UNAVAILABLE');
   const admin=await app.authorization.requireAdmin(request);
   if(!requireProfile&&request.body?.selectionDigest!==undefined&&!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;
   if(requireProfile&&bound.get(request)?.toLowerCase()!==admin.profileId.toLowerCase())return reply.code(409).send({code:'PROFILE_CHANGED',error:'Members session changed. Refresh this page.'});
   return service.assign(request.params.reviewId,admin.profileId,request.body);
  });
 });
}
