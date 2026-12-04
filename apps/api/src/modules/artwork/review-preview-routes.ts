import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import type {CandidateArtifactIdentity} from './candidate-artifacts.js';
import type {CandidateIntake,ReadyCandidateImage} from './candidate-intake.js';
import {ArtworkQueueError} from './review-queue.js';

const maxBytes=2*1024*1024;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const signature=Buffer.from([137,80,78,71,13,10,26,10]);
const ihdr=Buffer.from('IHDR');
const path='/api/admin/artwork/candidates/:id/revisions/:revision/preview';
type Params={id:string;revision:string};
type CurrentBinding={identity:CandidateArtifactIdentity;width:number;height:number};
type Options={
 enabled:true;
 origin:string;
 intake:Pick<CandidateIntake,'prepare'|'readReady'>;
 // A trusted local catalog resolver. This must verify a durable replacement
 // epoch and must never grant a source based on a browser-supplied reference.
 resolveCurrent:(candidateId:string,revision:number)=>Promise<CurrentBinding|null>;
};
class ProfileChanged extends Error {}
function checkPng(bytes:unknown):bytes is Buffer{
 return Buffer.isBuffer(bytes)&&bytes.length>=24&&bytes.length<=maxBytes&&bytes.subarray(0,8).equals(signature)&&
  bytes.readUInt32BE(8)===13&&bytes.subarray(12,16).equals(ihdr);
}
const edge=(n:number)=>Number.isSafeInteger(n)&&n>=1&&n<=2048;
function checkPrepared(result:ReadyCandidateImage):boolean{
 return result.mime==='image/png'&&checkPng(result.bytes)&&result.byteLength===result.bytes.length&&
  edge(result.width)&&edge(result.height)&&result.width===result.bytes.readUInt32BE(16)&&
  result.height===result.bytes.readUInt32BE(20)&&createHash('sha256').update(result.bytes).digest('hex')===result.checksum;
}
function sameBinding(a:CurrentBinding,b:CurrentBinding|null){
 return !!b&&a.identity.candidateId===b.identity.candidateId&&a.identity.revision===b.identity.revision&&
  a.identity.sourceChecksum===b.identity.sourceChecksum&&a.identity.targetFingerprint===b.identity.targetFingerprint&&
  a.width===b.width&&a.height===b.height;
}

/** Private admin operations registered only by explicitly attested startup. */
export function registerArtworkPreviewRoutes(app:FastifyInstance,options?:Options){
 if(options?.enabled!==true)return;
 const origin=new URL(options.origin);
 if(origin.protocol!=='https:'||origin.origin!==options.origin)throw new Error('A canonical HTTPS origin is required');
 const verifiedProfile=async(request:FastifyRequest)=>{
  const admin=await app.authorization.requireAdmin(request),expected=request.headers['x-expected-profile-id'];
  if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())throw new ProfileChanged();
 };
 const binding=async(request:FastifyRequest<{Params:Params}>)=>{
  const {id,revision:input}=request.params,revision=Number(input),candidateId=id.toLowerCase();
  if(!uuid.test(id)||!/^[1-9][0-9]{0,9}$/.test(input)||revision>2147483647||Object.keys(request.query as object).length)throw new ArtworkQueueError('invalid');
  const current=await options.resolveCurrent(candidateId,revision);
  if(!current||current.identity.candidateId!==candidateId||current.identity.revision!==revision||!edge(current.width)||!edge(current.height))
   throw new ArtworkQueueError('unavailable');
  await verifiedProfile(request);
  return current;
 };
 const confirmed=async(request:FastifyRequest,current:CurrentBinding)=>{
  const latest=await options.resolveCurrent(current.identity.candidateId,current.identity.revision);
  if(!sameBinding(current,latest))throw new ArtworkQueueError('conflict');
  await verifiedProfile(request);
 };
 app.register(async routes=>{
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff');
   await verifiedProfile(request);
   if(request.method==='PUT'&&request.headers.origin!==origin.origin)throw new AppGrantDenied();
  });
  routes.addContentTypeParser('image/png',{parseAs:'buffer',bodyLimit:maxBytes},(_request,body,done)=>done(null,body));
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof ProfileChanged)return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   if(error instanceof ArtworkQueueError)return reply.code(error.code==='invalid'?400:error.code==='conflict'?409:error.code==='capacity'?429:404).send({error:'Artwork preview unavailable'});
   const code=(error as {code?:unknown})?.code;
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Artwork image is too large'});
   if(code==='FST_ERR_CTP_INVALID_MEDIA_TYPE')return reply.code(415).send({error:'PNG image required'});
   return reply.code(503).send({error:'Artwork preview temporarily unavailable'});
  });
  routes.put<{Params:Params}>(path,{bodyLimit:maxBytes},async(request,reply)=>{
   if(request.headers['content-type']!=='image/png')return reply.code(415).send({error:'PNG image required'});
   if(!checkPng(request.body))throw new ArtworkQueueError('invalid');
   const current=await binding(request);
   await options.intake.prepare(current.identity,request.body,{width:current.width,height:current.height});
   await confirmed(request,current);
   return reply.code(204).send();
  });
  routes.get<{Params:Params}>(path,{exposeHeadRoute:false},async(request,reply)=>{
   const current=await binding(request),image=await options.intake.readReady(current.identity);
   if(!image||!checkPrepared(image))throw new ArtworkQueueError('unavailable');
   await confirmed(request,current);
   return reply.type('image/png').send(image.bytes);
  });
 });
}
