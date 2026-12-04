import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {isMediaOrigin} from '../members/registry-file-grants.js';
import {OfflineDeviceError,OfflineDeviceRateLimited,type OfflineDevices} from './devices.js';
import type {OfflineRangeService} from './range-service.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class Invalid extends Error{}
function id(value:unknown):string{if(typeof value!=='string'||!uuid.test(value))throw new Invalid();return value.toLowerCase();}
function object(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='deviceId,lease,manifest,signature')throw new Invalid();return value as Record<string,unknown>;}
function signature(value:unknown):Buffer{if(typeof value!=='string'||value.length!==86||!/^[A-Za-z0-9_-]+$/.test(value))throw new Invalid();const result=Buffer.from(value,'base64url');if(result.length!==64||result.toString('base64url')!==value)throw new Invalid();return result;}
function index(value:string):number{if(!/^(0|[1-9][0-9]{0,2})$/.test(value)||Number(value)>511)throw new Invalid();return Number(value);}

/** Not registered by the configured application. A public integration still
 * requires ingress, grant fencing, rate and snapshot-storage qualification. */
export function registerOfflineRangeRoutes(app:FastifyInstance,service?:OfflineRangeService,devices?:OfflineDevices,configuredOrigin?:string,options:{bookParts?:boolean;trackParts?:boolean;pilotProfileId?:string}={}){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff');const member=await app.authorization.requireMember(request);
   if(options.pilotProfileId&&member.profileId.toLowerCase()!==options.pilotProfileId)return reply.code(403).send({error:'Offline audiobook pilot unavailable'});
   if(!service||!devices||!configuredOrigin||!isMediaOrigin(configuredOrigin))return reply.code(503).send({error:'Offline range unavailable'});
   if(request.headers.origin!==configuredOrigin)return reply.code(403).send({error:'Request origin denied'});
   const expected=request.headers['x-expected-profile-id'];if(typeof expected!=='string'||expected.toLowerCase()!==member.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   if(Object.keys(request.query as object).length)throw new Invalid();owners.set(request,member.profileId.toLowerCase());
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof OfflineDeviceRateLimited)return reply.code(429).header('Retry-After','60').send({error:'Offline requests temporarily limited'});
   if(error instanceof Invalid)return reply.code(400).send({error:'Invalid offline range request'});
   if(error instanceof OfflineDeviceError)return reply.code(404).send({error:'Offline range unavailable'});
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Offline range request too large'});
   if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY'||code==='FST_ERR_CTP_INVALID_MEDIA_TYPE')return reply.code(400).send({error:'Invalid offline range request'});
   return reply.code(503).send({error:'Offline range unavailable'});
  });
  async function challenge(request:FastifyRequest,selectionId:string,chunk:number,available?:()=>Promise<boolean>,grouped=false){
   const owner=owners.get(request);if(!owner||!service||!devices)throw Error('Unavailable');const value=request.body;
   if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='deviceId,manifestHash')throw new Invalid();const body=value as Record<string,unknown>,device=id(body.deviceId);if(typeof body.manifestHash!=='string'||!/^[a-f0-9]{64}$/.test(body.manifestHash))throw new Invalid();
   if(grouped)await devices.admitGroupedRangeRequest(owner);else await devices.admitRequest(owner);
   if(available&&!await available())throw new OfflineDeviceError();
   return devices.beginRange(owner,device,selectionId,body.manifestHash,chunk);
  }
  async function deliver(request:FastifyRequest,reply:FastifyReply,chunkIndex:number,target:{trackId:string}|{bookId:string;partId:string;groupId?:string}){
   const owner=owners.get(request);if(!owner||!service||!devices)throw Error('Unavailable');
   const body=object(request.body),deviceId=id(body.deviceId),signed=signature(body.signature),range=request.headers.range;if(typeof body.lease!=='string'||body.lease.length>4096||typeof body.manifest!=='string'||body.manifest.length>65536||typeof range!=='string')throw new Invalid();
   if('groupId' in target&&target.groupId)await devices.admitGroupedRangeRequest(owner);else await devices.admitRequest(owner);
   const controller=new AbortController();reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort();});
   const reauthorize=async()=>{const member=await app.authorization.requireMember(request);if(member.profileId.toLowerCase()!==owner)throw new AppGrantDenied();};
   const input={owner,deviceId,index:chunkIndex,manifest:body.manifest,lease:body.lease,signature:signed,range,reauthorize,signal:controller.signal};
   const result='trackId' in target?await service.read({...input,...target}):await service.readBookPart({...input,...target});
   if(controller.signal.aborted)return reply;
   return reply.code(206).header('Content-Range',`bytes ${result.start}-${result.end}/${result.total}`).header('Content-Length',String(result.bytes.length)).type('application/octet-stream').send(result.bytes);
  }
  if(options.trackParts!==false){
   routes.post<{Params:{trackId:string;index:string}}>('/api/offline/tracks/:trackId/chunks/:index/challenge',{bodyLimit:2048},request=>
    challenge(request,id(request.params.trackId),index(request.params.index)));
   routes.post<{Params:{trackId:string;index:string}}>('/api/offline/tracks/:trackId/chunks/:index',{bodyLimit:73728},(request,reply)=>
    deliver(request,reply,index(request.params.index),{trackId:id(request.params.trackId)}));
  }
  if(options.bookParts===true){
   type BookParams={bookId:string;partId:string;index:string;groupId?:string};
   for(const grouped of [false,true]){
    const bookPath='/api/offline/books/:bookId'+(grouped?'/groups/:groupId':'')+'/parts/:partId/chunks/:index';
    routes.post<{Params:BookParams}>(bookPath+'/challenge',{bodyLimit:2048},request=>{
     const bookId=id(request.params.bookId),partId=id(request.params.partId);
     if(grouped)id(request.params.groupId);
     return challenge(request,partId,index(request.params.index),()=>service!.bookPartAvailable(bookId,partId),grouped);
    });
    routes.post<{Params:BookParams}>(bookPath,{bodyLimit:73728},(request,reply)=>
     deliver(request,reply,index(request.params.index),{bookId:id(request.params.bookId),partId:id(request.params.partId),groupId:grouped?id(request.params.groupId):undefined}));
   }
  }
 });
}
