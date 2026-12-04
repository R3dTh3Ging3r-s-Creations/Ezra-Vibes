import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthError } from '../../plugins/authentication.js';
import { AppGrantDenied } from '../members/member-repository.js';
import { ListeningError, type ListeningRepository } from './listening-repository.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeInteger=(value:unknown,min:number,max:number):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max;
function fields(body:unknown,keys:string[]):Record<string,unknown>{
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==keys.length||!keys.every(key=>Object.hasOwn(body,key)))throw new ListeningError('INVALID');
  return body as Record<string,unknown>;
}
function noQuery(request:FastifyRequest){if(!request.query||typeof request.query!=='object'||Array.isArray(request.query)||Object.keys(request.query).length)throw new ListeningError('INVALID');}
function cursor(value:unknown):{time:string;id:string}|undefined{
 if(value===undefined)return undefined;
 if(typeof value!=='string'||value.length>200||!/^[A-Za-z0-9_-]+$/.test(value))throw new ListeningError('INVALID');
 try{
  const data=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
  if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).sort().join()!=='id,time'||typeof data.id!=='string'||!uuid.test(data.id)||typeof data.time!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(data.time)||!Number.isFinite(Date.parse(data.time))||new Date(data.time).toISOString()!==`${data.time.slice(0,23)}Z`)throw new Error();
  return {time:data.time,id:data.id};
 }catch{throw new ListeningError('INVALID');}
}

export function registerListeningRoutes(app:FastifyInstance,repository?:ListeningRepository){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const owner=(await app.authorization.requireMember(request)).profileId;
   const expected=request.headers['x-expected-profile-id'];
   if(typeof expected!=='string'||expected.toLowerCase()!==owner.toLowerCase())return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
   owners.set(request,owner);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof ListeningError){
    if(error.code==='STALE')return reply.code(409).send({error:'Listening privacy settings changed. Refresh this page.'});
    if(error.code==='CONFLICT')return reply.code(409).send({error:'Listening event conflicts with a previous request.'});
    if(error.code==='LIMIT')return reply.code(429).send({error:'Listening history is full or receiving events too quickly.'});
    if(error.code==='INVALID')return reply.code(400).send({error:'Invalid listening request.'});
    return reply.code(404).send({error:'Audio unavailable.'});
   }
   return reply.code(503).send({error:'Listening history is temporarily unavailable.'});
  });
  const owner=(request:FastifyRequest)=>owners.get(request)!;
  const available=()=>{if(!repository)throw Error('Unavailable');return repository;};
  routes.get('/api/listening/settings',async request=>{noQuery(request);return available().settings(owner(request));});
  routes.put('/api/listening/settings',{bodyLimit:4096},async request=>{
   noQuery(request);const body=fields(request.body,['enabled','generation']);
   if(typeof body.enabled!=='boolean'||!safeInteger(body.generation,1,Number.MAX_SAFE_INTEGER))throw new ListeningError('INVALID');
   return available().setEnabled(owner(request),body.enabled,body.generation);
  });
  routes.post('/api/listening/events',{bodyLimit:4096},async request=>{
   noQuery(request);const body=fields(request.body,['id','mediaId','listenedMs','generation']);
   if(typeof body.id!=='string'||!uuid.test(body.id)||typeof body.mediaId!=='string'||!uuid.test(body.mediaId)||!safeInteger(body.listenedMs,10000,3600000)||!safeInteger(body.generation,1,Number.MAX_SAFE_INTEGER))throw new ListeningError('INVALID');
   await available().record(owner(request),{id:body.id.toLowerCase(),mediaId:body.mediaId.toLowerCase(),listenedMs:body.listenedMs,generation:body.generation});return {recorded:true};
  });
  routes.put<{Params:{eventId:string}}>('/api/listening/events/:eventId/completion',{bodyLimit:4096},async request=>{
   noQuery(request);const body=fields(request.body,['generation']);
   if(!uuid.test(request.params.eventId)||!safeInteger(body.generation,1,Number.MAX_SAFE_INTEGER))throw new ListeningError('INVALID');
   await available().finishMusic(owner(request),request.params.eventId.toLowerCase(),body.generation,'completed');return {completed:true};
  });
  routes.put<{Params:{eventId:string}}>('/api/listening/events/:eventId/skip',{bodyLimit:4096},async request=>{
   noQuery(request);const body=fields(request.body,['generation']);
   if(!uuid.test(request.params.eventId)||!safeInteger(body.generation,1,Number.MAX_SAFE_INTEGER))throw new ListeningError('INVALID');
   await available().finishMusic(owner(request),request.params.eventId.toLowerCase(),body.generation,'skipped');return {skipped:true};
  });
  routes.post('/api/listening/audiobook-events',{bodyLimit:4096},async request=>{
   noQuery(request);const body=fields(request.body,['id','bookId','chapterId','listenedMs','generation']);
   if(typeof body.id!=='string'||!uuid.test(body.id)||typeof body.bookId!=='string'||!uuid.test(body.bookId)||typeof body.chapterId!=='string'||!uuid.test(body.chapterId)||!safeInteger(body.listenedMs,10000,3600000)||!safeInteger(body.generation,1,Number.MAX_SAFE_INTEGER))throw new ListeningError('INVALID');
   await available().recordAudiobook(owner(request),{id:body.id.toLowerCase(),bookId:body.bookId.toLowerCase(),chapterId:body.chapterId.toLowerCase(),listenedMs:body.listenedMs,generation:body.generation});return {recorded:true};
  });
  routes.get<{Querystring:{after?:string}}>('/api/listening/history',async request=>{
   const query=request.query;if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>key!=='after'))throw new ListeningError('INVALID');
   return available().history(owner(request),cursor(query.after));
  });
  routes.delete('/api/listening/history',async request=>{noQuery(request);return available().clear(owner(request));});
  routes.delete<{Params:{eventId:string}}>('/api/listening/history/:eventId',async request=>{
   noQuery(request);if(!uuid.test(request.params.eventId))throw new ListeningError('INVALID');return available().clear(owner(request),request.params.eventId);
  });
 });
}
