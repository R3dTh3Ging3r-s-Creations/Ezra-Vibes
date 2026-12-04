import type {FastifyInstance} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {ProviderJobs,validProviderLookup} from './provider-jobs.js';
import {ProviderJobError} from './provider-evidence.js';
import {disabledProviderStatus,type ProviderConfiguration} from './provider-config.js';

const path='/api/admin/metadata/providers';
class InvalidRequest extends Error{}
/** Configuration status only. GET and reconnect perform zero network verification. */
export function registerProviderRoutes(app:FastifyInstance,options?:{configuration:ProviderConfiguration;origin:string;jobs?:ProviderJobs}){
 let origin:string|undefined;
 if(options){
  try{const parsed=new URL(options.origin);if(parsed.protocol!=='https:'||parsed.origin!==options.origin||parsed.username||parsed.password)throw Error();origin=parsed.origin;}
  catch{throw Error('Invalid metadata provider origin');}
 }
 app.register(async routes=>{
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request);
   const expected=request.headers['x-expected-profile-id'];
   if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   if(Object.keys(request.query as object).length)throw new InvalidRequest();
   if(request.method==='POST'&&options){
    const fetchSite=request.headers['sec-fetch-site'];
    if(request.headers.origin!==origin||fetchSite!==undefined&&fetchSite!=='same-origin')throw new AppGrantDenied();
   }
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Request too large.'});
   if(error instanceof ProviderJobError)return reply.code(error.code==='invalid'?400:error.code==='conflict'?409:error.code==='forbidden'?403:503).send({error:error.code==='conflict'?'Provider review changed. Refresh before retrying.':'Provider work unavailable.'});
   if(error instanceof InvalidRequest||code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'Invalid provider request.'});
   return reply.code(503).send({error:'Provider configuration unavailable.'});
  });
  routes.get(path,async()=>{const status=options?.configuration.status()??disabledProviderStatus();return {...status,lookupAvailable:!!options?.jobs&&status.musicbrainz==='ready',fingerprintAvailable:!!options?.jobs?.fingerprintAvailable&&status.acoustid==='ready'};});
  if(options?.jobs){
   const jobs=options.jobs;
   routes.get('/api/admin/metadata/provider-sources',async request=>jobs.sources((await app.authorization.requireAdmin(request)).profileId));
   routes.get<{Params:{id:string}}>('/api/admin/metadata/provider-jobs/:id',async request=>jobs.get((await app.authorization.requireAdmin(request)).profileId,request.params.id));
   routes.post('/api/admin/metadata/provider-lookups',{bodyLimit:1024},async(request,reply)=>{
    if(!validProviderLookup(request.body))throw new InvalidRequest();
    const status=options.configuration.status();if(status.musicbrainz!=='ready'||request.body.method==='fingerprint'&&(status.acoustid!=='ready'||!jobs.fingerprintAvailable))throw new ProviderJobError('unavailable');
    const control=new AbortController(),abort=()=>control.abort();request.raw.once('aborted',abort);reply.raw.once('close',abort);
    try{return await jobs.lookup((await app.authorization.requireAdmin(request)).profileId,request.body,control.signal);}
    finally{request.raw.off('aborted',abort);reply.raw.off('close',abort);}
   });
   routes.post<{Params:{id:string}}>('/api/admin/metadata/candidates/:id/recording-year-review',{bodyLimit:256},async request=>{
    const b=request.body;if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).sort().join(',')!=='decision,revision'||!('revision' in b)||typeof b.revision!=='string'||!('decision' in b)||(b.decision!=='confirm'&&b.decision!=='withdraw'))throw new InvalidRequest();
    return jobs.review((await app.authorization.requireAdmin(request)).profileId,{candidateId:request.params.id,evidenceRevision:b.revision,decision:b.decision});
   });
  }
  routes.post(path+'/reconnect',{bodyLimit:256},async(request,reply)=>{
   if(request.body!==undefined&&(!request.body||typeof request.body!=='object'||Array.isArray(request.body)||Object.keys(request.body).length))throw new InvalidRequest();
   if(!options)return reply.code(503).send({error:'Providers are disabled.'});
   const status=await options.configuration.reconnect();return {...status,lookupAvailable:!!options.jobs&&status.musicbrainz==='ready',fingerprintAvailable:!!options.jobs?.fingerprintAvailable&&status.acoustid==='ready'};
  });
 });
}
