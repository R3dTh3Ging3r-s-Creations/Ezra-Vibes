import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {AudiobookManifestError,type AudiobookUploadManifestStore} from './audiobook-upload-manifest.js';
import {resumableChunkSize,resumableTtlSeconds} from './resumable-create-route.js';
import {ResumableUploadError} from './resumable-session-store.js';

export type AudiobookUploadGroups=Pick<AudiobookUploadManifestStore,'declare'|'createPart'|'seal'>;
const prefix='/api/uploads/resumable/audiobook-groups';
const readExact=(body:unknown,fields:string):Record<string,unknown>=>{
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!==fields)throw new AudiobookManifestError('invalid');
 return body as Record<string,unknown>;
};
const replyFailure=(reply:FastifyReply,error:unknown)=>{
 if(error instanceof AudiobookManifestError||error instanceof ResumableUploadError){
  const code=error.code==='invalid'?400:error.code==='conflict'||error.code==='incomplete'?409:error.code==='capacity'?429:404;
  return reply.code(code).send({error:error.code==='incomplete'?'Audiobook group needs all verified parts':error.message,code:error.code});
 }
 return reply.code(503).send({error:'Audiobook upload group unavailable'});
};

export function registerAudiobookUploadGroups(app:FastifyInstance,groups:AudiobookUploadGroups){
 const owners=new WeakMap<FastifyRequest,string>();
 const preflight=async(request:FastifyRequest,reply:FastifyReply)=>{
  reply.header('Cache-Control','private, no-store');
  const member=await app.authorization.requireMember(request);
  if(!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
  if(Object.keys(request.query as object).length)return reply.code(400).send({error:'Query fields are not supported'});
  owners.set(request,member.profileId);
 };
 const options={onRequest:preflight,bodyLimit:4096};
 const owner=(request:FastifyRequest)=>owners.get(request)!;
 app.post(prefix,options,async(request,reply)=>{
  try{
   const {partCount,requestId}=readExact(request.body,'partCount,requestId');
   if(typeof partCount!=='number'||typeof requestId!=='string')throw new AudiobookManifestError('invalid');
   return reply.code(201).send(await groups.declare(owner(request),partCount,requestId));
  }catch(error){return replyFailure(reply,error);}
 });
 app.post<{Params:{id:string;ordinal:string}}>(prefix+'/:id/parts/:ordinal',options,async(request,reply)=>{
  try{
   const {id,ordinal}=request.params;
   if(!/^[1-8]$/.test(ordinal))throw new AudiobookManifestError('invalid');
   const {backupConfirmed,contentHash,filename,requestId,sizeBytes}=readExact(request.body,'backupConfirmed,contentHash,filename,requestId,sizeBytes');
   if(backupConfirmed!==true||typeof contentHash!=='string'||typeof filename!=='string'||typeof requestId!=='string'||typeof sizeBytes!=='number')throw new AudiobookManifestError('invalid');
   const session=await groups.createPart(owner(request),id,Number(ordinal),{backupConfirmed,contentHash,filename,requestId,sizeBytes,chunkSize:resumableChunkSize,ttlSeconds:resumableTtlSeconds});
   const {id:sessionId,status,chunkSize,chunkCount,receivedBytes,receivedChunks,expiresAt}=session;
   return reply.code(201).send({id:sessionId,status,chunkSize,chunkCount,receivedBytes,receivedChunks,expiresAt});
  }catch(error){return replyFailure(reply,error);}
 });
 app.post<{Params:{id:string}}>(prefix+'/:id/seal',{...options,bodyLimit:2},async(request,reply)=>{
  try{
   if(request.body!==undefined)readExact(request.body,'');
   return await groups.seal(owner(request),request.params.id);
  }catch(error){return replyFailure(reply,error);}
 });
}

export interface AudiobookGroupDecision {
 listPending?:AudiobookUploadManifestStore['listPending'];
 decide(actor:string,id:string,input:{decision:'approve'|'reject';manifestSha256:string}):Promise<{id:string;state:'approved_unpublished'|'rejected';manifestSha256:string}>;
}

export function registerAudiobookGroupDecision(app:FastifyInstance,review:AudiobookGroupDecision){
 const listPending=review.listPending;
 if(listPending)app.get('/api/admin/uploads/audiobook-groups',async(request,reply)=>{
  reply.header('Cache-Control','private, no-store');
  const admin=await app.authorization.requireAdmin(request);
  if(!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;
  if(Object.keys(request.query as object).length)return reply.code(400).send({error:'Query fields are not supported'});
  try{return await listPending(admin.profileId);}catch(error){return replyFailure(reply,error);}
 });
 const actors=new WeakMap<FastifyRequest,string>();
 app.post<{Params:{id:string}}>('/api/admin/uploads/audiobook-groups/:id/decision',{
  bodyLimit:4096,
  async onRequest(request,reply){
   reply.header('Cache-Control','private, no-store');
   const admin=await app.authorization.requireAdmin(request);
   if(!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;
   if(Object.keys(request.query as object).length)return reply.code(400).send({error:'Query fields are not supported'});
   actors.set(request,admin.profileId);
  },
 },async(request,reply)=>{
  try{
   const {decision,manifestSha256}=readExact(request.body,'decision,manifestSha256');
   if((decision!=='approve'&&decision!=='reject')||typeof manifestSha256!=='string')throw new AudiobookManifestError('invalid');
   return await review.decide(actors.get(request)!,request.params.id,{decision,manifestSha256});
  }catch(error){return replyFailure(reply,error);}
 });
}
