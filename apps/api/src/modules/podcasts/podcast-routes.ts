import {setPodcastSource} from './podcast-admin.js';
import { AuthError } from '../../plugins/authentication.js';
import { AppGrantDenied } from '../members/member-repository.js';
import type {FastifyInstance} from 'fastify';
import type {PodcastService} from './podcast-catalog.js';
import {PodcastDirectoryService} from './directory-service.js';
import {PodcastDirectoryError} from './directory-provider.js';
export function registerPodcastRoutes(app:FastifyInstance,service?:PodcastService,directory=new PodcastDirectoryService()){
 app.register(async routes=>{
  routes.addHook('onRequest',async(request,reply)=>{reply.header('Cache-Control','private, no-store');await app.authorization.requireMember(request);});
  routes.setErrorHandler((error,_req,reply)=>{if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});if(error instanceof PodcastDirectoryError)return reply.code(error.statusCode).send({code:error.code,error:error.message});const code=error instanceof Error?error.message:"PODCAST_UNAVAILABLE";const known=['EGRESS_UNAVAILABLE','SOURCE_DISABLED','REVIEW_REQUIRED','INVALID_INPUT','INVALID_RANGE','RANGE_UNSUPPORTED','RANGE_MISMATCH','PLAYBACK_UNAVAILABLE'];return reply.code(known.includes(code)?(code==='INVALID_INPUT'||code==='INVALID_RANGE'?400:503):503).send({code:known.includes(code)?code:'PODCAST_UNAVAILABLE'});});
  const available=()=>{if(!service)throw new Error('EGRESS_UNAVAILABLE');return service;};
  routes.get('/api/podcasts/discovery',async request=>available().repository.discovery((await app.authorization.requireMember(request)).profileId));
  routes.get('/api/podcasts/shows',async request=>available().repository.list((await app.authorization.requireMember(request)).profileId));
  routes.post('/api/podcasts/shows',async request=>{
   if(Object.keys(request.query as object).length)throw new Error('INVALID_INPUT');
   const feedUrl=await directory.resolveSelection(request.body);
   return available().save((await app.authorization.requireMember(request)).profileId,feedUrl);
  });
  routes.get<{Params:{id:string}}>('/api/podcasts/shows/:id/episodes',async request=>available().repository.episodes((await app.authorization.requireMember(request)).profileId,request.params.id));
  routes.put<{Params:{id:string};Body:{followed:boolean}}>('/api/podcasts/shows/:id/follow',async request=>{if(typeof request.body?.followed!=='boolean'||Object.keys(request.body).length!==1)throw new Error('INVALID_INPUT');await available().repository.follow((await app.authorization.requireMember(request)).profileId,request.params.id,request.body.followed);return {ok:true};});
  routes.put<{Params:{id:string};Body:{seconds:number;played:boolean}}>('/api/podcasts/episodes/:id/progress',async request=>{if(typeof request.body?.played!=='boolean'||typeof request.body.seconds!=='number'||Object.keys(request.body).length!==2)throw new Error('INVALID_INPUT');await available().repository.progress((await app.authorization.requireMember(request)).profileId,request.params.id,request.body.seconds,request.body.played);return {ok:true};});
  routes.post<{Params:{id:string}}>('/api/podcasts/shows/:id/refresh',async request=>available().refresh((await app.authorization.requireMember(request)).profileId,request.params.id));
  routes.put<{Params:{id:string};Body:{enabled:boolean}}>('/api/podcasts/shows/:id/source',async request=>{const actor=await app.authorization.requireAdmin(request);if(typeof request.body?.enabled!=='boolean'||Object.keys(request.body).length!==1)throw new Error('INVALID_INPUT');await setPodcastSource(available().repository,actor.profileId,request.params.id,request.body.enabled);return {ok:true};});
  routes.put<{Params:{id:string};Body:{removed:boolean}}>('/api/podcasts/shows/:id/removal',async request=>{const actor=await app.authorization.requireAdmin(request);if(typeof request.body?.removed!=='boolean'||Object.keys(request.body).length!==1)throw Error('INVALID_INPUT');await available().repository.removeSource(actor.profileId,request.params.id,request.body.removed);return {ok:true};});
  routes.get('/api/podcasts/identity-reviews',async request=>{await app.authorization.requireAdmin(request);return available().repository.reviews();});
  routes.put<{Params:{id:string};Body:{choice:string}}>('/api/podcasts/identity-reviews/:id',async request=>{const actor=await app.authorization.requireAdmin(request);if(typeof request.body?.choice!=='string'||Object.keys(request.body).length!==1)throw Error('INVALID_INPUT');await available().repository.resolveReview(actor.profileId,request.params.id,request.body.choice);return {ok:true};});
  for(const kind of ['shows','episodes'] as const)routes.get<{Params:{id:string}}>(`/api/podcasts/${kind}/:id/artwork`,async(request,reply)=>{
   const controller=new AbortController();reply.raw.once('close',()=>controller.abort());
   const art=await available().artwork(kind,request.params.id,controller.signal);
   return reply.header('Content-Type',art.mime).header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'none'; sandbox").send(art.bytes);
  });
  routes.get<{Params:{id:string}}>('/api/podcasts/episodes/:id/stream',async(request,reply)=>{
   const download=await available().resolveDownload((await app.authorization.requireMember(request)).profileId,request.params.id);
   const controller=new AbortController();reply.raw.once('close',()=>controller.abort());
   const result=await download.open(request.headers.range,controller.signal);reply.code(result.status);for(const [key,value]of Object.entries(result.headers))reply.header(key,value);return reply.send(result.stream);
  });
  routes.get<{Params:{id:string}}>('/api/podcasts/episodes/:id/playback',async request=>{
   const member=await app.authorization.requireMember(request);
   const podcast=available() as PodcastService & {playbackUrl?:(memberId:string,episodeId:string)=>Promise<string>};
   if(!podcast.playbackUrl)throw Error('PLAYBACK_UNAVAILABLE');
   return {url:await podcast.playbackUrl(member.profileId,request.params.id)};
  });
 });
}
