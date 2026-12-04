import type {Pool} from 'pg';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {CandidateQueueError,type MetadataCandidateQueue} from './provider-queue.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
/** Admin review only. There is intentionally no provider-ingestion route. */
export function registerCandidateQueueRoutes(app:FastifyInstance,repo?:Pick<MetadataCandidateQueue,'list'|'decide'|'remove'>,fenceLegacyApply=false,database?:Pool){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request);
   const expected=request.headers['x-expected-profile-id'];
   if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   owners.set(request,admin.profileId);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof CandidateQueueError){const status=error.code==='invalid'?400:error.code==='conflict'?409:error.code==='capacity'?429:error.code==='forbidden'?403:error.code==='disabled'?503:404;return reply.code(status).send({error:error.code==='conflict'?'Candidate changed or a title correction already exists. Refresh and try again.':error.code==='disabled'?'Applying provider titles is not available yet.':'Metadata candidate unavailable.'});}
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Request too large.'});
   if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'Invalid metadata request.'});
   return reply.code(503).send({error:'Metadata review temporarily unavailable.'});
  });
  const checked=()=>{if(!repo)throw Error('Unavailable');return repo;};
  routes.get('/api/admin/metadata/candidates',async request=>{
   const query=request.query as Record<string,unknown>;
   if(!query||Object.keys(query).some(key=>!['limit','cursor'].includes(key))||query.limit!==undefined&&(typeof query.limit!=='string'||!/^([1-9]|[1-9][0-9]|100)$/.test(query.limit))||query.cursor!==undefined&&(typeof query.cursor!=='string'||!uuid.test(query.cursor)))throw new CandidateQueueError('invalid');
   const page=await checked().list({limit:query.limit===undefined?20:Number(query.limit),...(query.cursor?{cursor:query.cursor as string}:{})});
   let applyAvailable=false;
   if(fenceLegacyApply&&database&&app.hasDecorator('providerSourceAccess')){
    try{applyAvailable=(await database.query("SELECT to_regclass('applied_music_title_selections') IS NOT NULL AS ready")).rows[0]?.ready===true;}catch{/* Report unavailable; review remains usable. */}
   }
   return {...page,applyAvailable};
  });
  routes.post<{Params:{id:string}}>('/api/admin/metadata/candidates/:id/decision',{bodyLimit:2048},async(request,reply)=>{
   if(!uuid.test(request.params.id)||Object.keys(request.query as object).length||!request.body||typeof request.body!=='object'||Array.isArray(request.body))throw new CandidateQueueError('invalid');
   const body=request.body as Record<string,unknown>;
   if(Object.keys(body).sort().join()!=='revision,status'||typeof body.revision!=='number'||!Number.isSafeInteger(body.revision)||body.revision<1||body.status!=='accepted'&&body.status!=='rejected')throw new CandidateQueueError('invalid');
   await checked().decide(owners.get(request)!,request.params.id,body.revision,body.status);return reply.code(204).send();
  });
  routes.delete<{Params:{id:string}}>('/api/admin/metadata/candidates/:id',{bodyLimit:2048},async(request,reply)=>{
   if(!uuid.test(request.params.id)||Object.keys(request.query as object).length||!request.body||typeof request.body!=='object'||Array.isArray(request.body))throw new CandidateQueueError('invalid');
   const body=request.body as Record<string,unknown>;
   if(Object.keys(body).join()!=='revision'||typeof body.revision!=='number'||!Number.isSafeInteger(body.revision)||body.revision<1)throw new CandidateQueueError('invalid');
   await checked().remove(owners.get(request)!,request.params.id,body.revision);return reply.code(204).send();
  });
  routes.post<{Params:{id:string}}>('/api/admin/metadata/candidates/:id/apply-title',{bodyLimit:2048},async(request,reply)=>{
   if(fenceLegacyApply)return reply.code(409).send({error:'Use the versioned provider receipt application flow',code:'MUSIC_TITLE_RELOAD_REQUIRED'});
   return reply.code(503).send({error:'Verified provider title application is unavailable.'});
  });
 });
}
