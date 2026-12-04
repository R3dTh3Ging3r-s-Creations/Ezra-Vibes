import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {isMediaOrigin} from '../members/registry-file-grants.js';
import {OfflineDeviceError,OfflineDeviceRateLimited,type OfflineDevices} from './devices.js';
import type {OfflineTrackManifestBuilder} from './manifest-builder.js';
import type {EmbeddedBookPreparation} from './embedded-book-preparation.js';
import type {OfflineBookManifestBuilder} from './book-manifest-builder.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class Invalid extends Error{}
function object(body:unknown,keys:string):Record<string,unknown>{
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!==keys)throw new Invalid();return body as Record<string,unknown>;
}
function id(value:unknown):string{if(typeof value!=='string'||!uuid.test(value))throw new Invalid();return value.toLowerCase();}
function bytes(value:unknown,size:number):Buffer{
 if(typeof value!=='string'||value.length!==Math.ceil(size*4/3)||!/^[A-Za-z0-9_-]+$/.test(value))throw new Invalid();
 const decoded=Buffer.from(value,'base64url');if(decoded.length!==size||decoded.toString('base64url')!==value)throw new Invalid();return decoded;
}
/** Unwired by default. The expected origin must come from trusted configuration,
 * never Host or forwarded headers. Callers must deliberately inject a signer. */
export function registerOfflineDeviceRoutes(app:FastifyInstance,service?:OfflineDevices,configuredOrigin?:string,manifestBuilder?:OfflineTrackManifestBuilder,options:{bookManifestBuilder?:OfflineBookManifestBuilder;pilotProfileId?:string;prepared?:EmbeddedBookPreparation}={}){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const member=await app.authorization.requireMember(request);
   if(options.pilotProfileId&&member.profileId.toLowerCase()!==options.pilotProfileId)return reply.code(403).send({error:'Offline audiobook pilot unavailable'});
   if(!service||!configuredOrigin||!isMediaOrigin(configuredOrigin))return reply.code(503).send({error:'Offline devices are unavailable'});
   const capabilityRead=request.method==='GET'&&(request.routeOptions.url==='/api/offline/books/device-config'||request.routeOptions.url==='/api/offline/books/:bookId/availability');
   const {origin,'sec-fetch-site':fetchSite}=request.headers;
   if(capabilityRead
    ? (origin!==undefined&&origin!==configuredOrigin)||(fetchSite!==undefined&&fetchSite!=='same-origin')
    : origin!==configuredOrigin)return reply.code(403).send({error:'Request origin denied'});
   const expected=request.headers['x-expected-profile-id'];if(typeof expected!=='string'||expected.toLowerCase()!==member.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   if(Object.keys(request.query as object).length)throw new Invalid();owners.set(request,member.profileId);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof OfflineDeviceRateLimited)return reply.code(429).header('Retry-After','60').send({error:'Offline device requests are temporarily limited'});
   if(error instanceof Invalid)return reply.code(400).send({error:'Invalid offline device request'});
   if(error instanceof OfflineDeviceError)return reply.code(404).send({error:'Offline device unavailable'});
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
   if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY'||code==='FST_ERR_CTP_INVALID_MEDIA_TYPE')return reply.code(400).send({error:'Invalid offline device request'});
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Offline device request too large'});
   return reply.code(503).send({error:'Offline devices are unavailable'});
  });
  const checked=(request:FastifyRequest)=>{const owner=owners.get(request);if(!service||!owner)throw Error('Unavailable');return {owner,service};};
  const opts={bodyLimit:2048};
  routes.post('/api/offline/devices/enroll',opts,async request=>{const b=object(request.body,'publicKey'),key=bytes(b.publicKey,91),c=checked(request);await c.service.admitRequest(c.owner);return c.service.beginEnrollment(c.owner,key);});
  routes.post('/api/offline/devices/renew',opts,async request=>{const b=object(request.body,'deviceId'),device=id(b.deviceId),c=checked(request);await c.service.admitRequest(c.owner);return c.service.beginRenewal(c.owner,device);});
  routes.post('/api/offline/devices/complete',opts,async request=>{const b=object(request.body,'deviceId,signature'),device=id(b.deviceId),signature=bytes(b.signature,64),c=checked(request);await c.service.admitRequest(c.owner);return {lease:await c.service.complete(c.owner,device,signature)};});
  routes.post('/api/offline/devices/revoke',opts,async request=>{const b=object(request.body,'deviceId'),device=id(b.deviceId),c=checked(request);await c.service.admitRequest(c.owner);await c.service.revoke(c.owner,device);return {ok:true};});
  routes.post('/api/offline/manifests/challenge',opts,async request=>{const b=object(request.body,'deviceId,mediaId'),device=id(b.deviceId),media=id(b.mediaId),c=checked(request);if(!manifestBuilder)throw Error('Unavailable');await c.service.admitRequest(c.owner);return c.service.beginManifest(c.owner,device,media);});
  routes.post('/api/offline/manifests/issue',{bodyLimit:8192},async(request,reply)=>{
   const b=object(request.body,'deviceId,lease,mediaId,signature'),device=id(b.deviceId),media=id(b.mediaId),signature=bytes(b.signature,64),c=checked(request);
   if(typeof b.lease!=='string'||b.lease.length>4096)throw new Invalid();if(!manifestBuilder)throw Error('Unavailable');
   await c.service.admitRequest(c.owner);const controller=new AbortController();reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort();});
   const reauthorize=async()=>{const member=await app.authorization.requireMember(request);if(member.profileId.toLowerCase()!==c.owner.toLowerCase())throw new AppGrantDenied();};
   const manifest=await manifestBuilder.issue(c.owner,device,media,signature,b.lease,reauthorize,controller.signal);if(controller.signal.aborted)return reply;return {manifest};
  });
  const bookBuilder=options.bookManifestBuilder;
  if(bookBuilder){
   const publicVerifier=async(request:FastifyRequest)=>{
    const c=checked(request);
    if(request.body!==undefined)throw new Invalid();
    return {version:1,signerPublicKey:c.service.verifierPublicKey()};
   };
   routes.get('/api/offline/books/device-config',{exposeHeadRoute:false},publicVerifier);
   routes.post('/api/offline/books/device-config',opts,publicVerifier);
   routes.get<{Params:{bookId:string}}>('/api/offline/books/:bookId/availability',{exposeHeadRoute:false},async request=>{
    checked(request);
    if(request.body!==undefined)throw new Invalid();
    return bookBuilder.availability(id(request.params.bookId));
   });
   if(options.prepared)routes.post<{Params:{bookId:string}}>('/api/offline/books/:bookId/preparation',opts,async request=>{
    const c=checked(request),bookId=id(request.params.bookId),deviceId=id(object(request.body,'deviceId').deviceId);
    await c.service.admitRequest(c.owner);
    await c.service.requireActivePreparationDevice(c.owner,deviceId);
    return options.prepared!.status(bookId,c.owner);
   });
   for(const grouped of options.prepared?[false,true]:[false]){
   const bookPath='/api/offline/books/:bookId'+(grouped?'/groups/:groupId':'')+'/manifest';
   routes.post<{Params:{bookId:string;groupId?:string}}>(bookPath+'/challenge',opts,async request=>{
    const c=checked(request),bookId=id(request.params.bookId),deviceId=id(object(request.body,'deviceId').deviceId);
    await c.service.admitRequest(c.owner);
    return c.service.beginManifest(c.owner,deviceId,grouped?id(request.params.groupId):bookId);
   });
   routes.post<{Params:{bookId:string;groupId?:string}}>(bookPath+'/issue',{bodyLimit:8192},async(request,reply)=>{
    const c=checked(request),bookId=id(request.params.bookId);
    const b=object(request.body,'deviceId,lease,signature'),deviceId=id(b.deviceId),proof=bytes(b.signature,64);
    if(typeof b.lease!=='string'||b.lease.length>4096)throw new Invalid();
    await c.service.admitRequest(c.owner);
    const controller=new AbortController();reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort();});
    const reauthorize=async()=>{const member=await app.authorization.requireMember(request);if(member.profileId.toLowerCase()!==c.owner.toLowerCase())throw new AppGrantDenied();};
    const manifest=await bookBuilder.issue({owner:c.owner,deviceId,bookId,groupId:grouped?id(request.params.groupId):undefined,proof,lease:b.lease,reauthorize,signal:controller.signal});
    if(controller.signal.aborted)return reply;
    return {manifest};
   });
   }
  }
 });
}
