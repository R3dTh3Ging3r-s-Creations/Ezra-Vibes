import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {EditionCreditsError,type AudiobookEditionCredits} from './edition-credits.js';

const path='/api/admin/audiobooks/:bookId/credits';
export function registerAudiobookEditionCreditRoutes(app:FastifyInstance,service?:AudiobookEditionCredits){
 if(!service)return;
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const admin=await app.authorization.requireAdmin(request);
   if(!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;
   if(Object.keys(request.query as object).length)throw new EditionCreditsError('INVALID');
   owners.set(request,admin.profileId);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof EditionCreditsError){
    if(error.code==='UNAVAILABLE')return reply.code(404).send({code:error.code,error:'No verified edition available'});
    if(error.code==='STALE')return reply.code(409).send({code:error.code,error:'Book credits changed. Reload and try again.'});
    return reply.code(400).send({code:error.code,error:'Invalid book credits request'});
   }
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
   if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'Invalid book credits request'});
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Book credits request too large'});
   return reply.code(503).send({error:'Book credits temporarily unavailable'});
  });
  routes.get<{Params:{bookId:string}}>(path,async request=>service.get(request.params.bookId.toLowerCase()));
  routes.put<{Params:{bookId:string};Body:unknown}>(path,{bodyLimit:8192},async(request,reply)=>{
   const current=await app.authorization.requireAdmin(request);
   if(owners.get(request)!==current.profileId)return reply.code(409).send({code:'PROFILE_CHANGED',error:'Members session changed'});
   const body=request.body;
   if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join()!=='credits,revision')
    throw new EditionCreditsError('INVALID');
   const {revision,credits}=body as Record<string,unknown>;
   if(typeof revision!=='string')throw new EditionCreditsError('INVALID');
   return service.replace(request.params.bookId.toLowerCase(),current.profileId,revision,credits);
  });
 });
}
