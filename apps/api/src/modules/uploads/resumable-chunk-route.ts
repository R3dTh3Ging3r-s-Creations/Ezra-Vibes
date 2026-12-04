import {Transform} from 'node:stream';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import type {ResumableChunkWriter} from './resumable-chunk-writer.js';
import {ResumableUploadError} from './resumable-session-store.js';

const octets='application/octet-stream';
const maxBytes=4*1024*1024;
const maxInFlight=8;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function registerResumableChunkWrite(app:FastifyInstance,writer:Pick<ResumableChunkWriter,'write'>,options?:{bodyIdleMs:number}) {
 const idle=options?.bodyIdleMs;
 if(idle!==undefined&&(!Number.isSafeInteger(idle)||idle<100||idle>120000))throw Error('Invalid upload body idle deadline');
 app.register(async routes=>{
  // The legacy upload endpoint still receives a stream, not a Buffer.
  if(routes.hasContentTypeParser(octets))routes.removeContentTypeParser(octets);
  routes.addContentTypeParser(octets,{parseAs:'buffer',bodyLimit:maxBytes},(_request,body,done)=>done(null,body));
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   const code=(error as {code?:unknown}).code;
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Upload chunk is too large'});
   if(code==='FST_ERR_CTP_INVALID_CONTENT_LENGTH')return reply.code(400).send({error:'Invalid upload chunk length'});
   return reply.code(503).send({error:'Upload chunk unavailable'});
  });
  const admitted=new WeakMap<FastifyRequest,{ownerId:string;writing:boolean}>();
  let inFlight=0;
  function release(request:FastifyRequest) {
   if(admitted.delete(request))inFlight--;
  }
  function releaseIfNotWriting(request:FastifyRequest) {
   if(!admitted.get(request)?.writing)release(request);
  }
  routes.addHook('onResponse',async request=>releaseIfNotWriting(request));
  routes.addHook('onRequestAbort',async request=>releaseIfNotWriting(request));
  routes.addHook('onTimeout',async request=>releaseIfNotWriting(request));
  // Trusted, route-local opt-in only. Do not set a shared socket timeout:
  // the connection may be reused and the durable writer owns completion.
  if(idle!==undefined){
   const disposeByRequest=new WeakMap<FastifyRequest,()=>void>();
   const disposeRequest=(request:FastifyRequest)=>disposeByRequest.get(request)?.();
   routes.addHook('onError',async request=>disposeRequest(request));
   routes.addHook('onResponse',async request=>disposeRequest(request));
   routes.addHook('preParsing',(request,_reply,payload,done)=>{
    if(!admitted.has(request)){done(null,payload);return;}
    let timer:ReturnType<typeof setTimeout>|undefined;
    const stop=()=>{if(timer)clearTimeout(timer);timer=undefined;};
    const arm=()=>{stop();timer=setTimeout(()=>{
     // Stop at the pre-commit boundary; callers reconcile durable progress
     // after a disconnected request rather than assuming an HTTP receipt.
     releaseIfNotWriting(request);dispose();request.raw.destroy();
    },idle);};
    const watched=Object.assign(new Transform({
     transform(bytes:Buffer,_encoding,callback){watched.receivedEncodedLength+=bytes.length;arm();callback(null,bytes);},
    }),{receivedEncodedLength:0});
    const fail=(error:Error)=>watched.destroy(error);
    payload.once('error',fail);
    payload.once('end',stop);
    const dispose=()=>{
     if(!disposeByRequest.delete(request))return;
     stop();payload.unpipe(watched);payload.off('error',fail);payload.off('end',stop);
     request.raw.off('aborted',dispose);watched.off('close',dispose);watched.destroy();
    };
    disposeByRequest.set(request,dispose);
    watched.once('close',dispose);
    request.raw.once('aborted',dispose);
    arm();done(null,payload.pipe(watched));
   });
  }
  routes.put<{Params:{id:string;index:string}}>('/api/uploads/resumable/:id/chunks/:index',{
   bodyLimit:maxBytes,
   async onRequest(request,reply) {
    reply.header('Cache-Control','private, no-store');
    const member=await app.authorization.requireMember(request);
    if(!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
    if(!uuid.test(request.params.id)||!/^(?:0|[1-9][0-9]{0,3})$/.test(request.params.index))return reply.code(404).send({error:'Upload chunk unavailable'});
    if(request.headers['content-type']?.toLowerCase()!==octets)return reply.code(415).send({error:'Expected an audio upload chunk'});
    if(request.raw.aborted)return reply;
    if(inFlight>=maxInFlight)return reply.code(429).send({error:'Upload capacity reached'});
    admitted.set(request,{ownerId:member.profileId,writing:false});inFlight++;
   },
  },async(request,reply)=>{
   const session=admitted.get(request);
   if(!session)return reply.code(503).send({error:'Upload chunk unavailable'});
   if(!Buffer.isBuffer(request.body)||request.body.byteLength===0||request.body.byteLength>maxBytes)
    return reply.code(400).send({error:'Invalid upload chunk'});
   if(request.raw.aborted){release(request);return reply;}
   session.writing=true;
   try{
    const {duplicate}=await writer.write({sessionId:request.params.id,ownerId:session.ownerId,index:Number(request.params.index),bytes:request.body});
    return reply.code(duplicate?200:201).send({duplicate});
   }catch(error){
    if(error instanceof ResumableUploadError){
     if(error.code==='invalid')return reply.code(400).send({error:'Invalid upload chunk'});
     if(error.code==='conflict')return reply.code(409).send({error:'Upload chunk changed'});
     if(error.code==='capacity')return reply.code(429).send({error:'Upload capacity reached'});
    }
    return reply.code(503).send({error:'Upload chunk unavailable'});
   }finally{release(request);}
  });
 });
}
