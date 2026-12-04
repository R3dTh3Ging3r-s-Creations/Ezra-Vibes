import type {FastifyInstance,FastifyRequest} from 'fastify';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {ResumableUploadError} from './resumable-session-store.js';
import type {ResumableFinalizer} from './resumable-finalizer.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function registerResumableFinalize(app:FastifyInstance,finalize:ResumableFinalizer){
 const owners=new WeakMap<FastifyRequest,string>();
 let busy=false;
 app.post<{Params:{id:string}}>('/api/uploads/resumable/:id/finalize',{
  bodyLimit:2,
  async onRequest(request,reply){
   reply.header('Cache-Control','private, no-store');
   const member=await app.authorization.requireMember(request);
   if(!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
   if(!uuid.test(request.params.id))return reply.code(404).send({error:'Upload unavailable'});
   const {['content-length']:length,['transfer-encoding']:encoding}=request.headers;
   const explicitJson=request.headers['content-type']?.toLowerCase()==='application/json';
   // A small explicit JSON body survives intermediaries that reframe empty POSTs.
   if(!explicitJson&&(encoding!==undefined||(length!==undefined&&length!=='0')))
    return reply.code(400).send({error:'Upload finalization needs no body'});
   owners.set(request,member.profileId);
  },
 },async(request,reply)=>{
  const owner=owners.get(request);
  if(!owner)return reply.code(503).send({error:'Upload unavailable'});
  const body=request.body;
  if(body!==undefined&&(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==0))
   return reply.code(400).send({error:'Upload finalization only accepts empty JSON'});
  if(request.raw.aborted)return reply;
  if(busy)return reply.code(429).send({error:'Another upload is being prepared'});
  busy=true;
  try{
   const receipt=await finalize(request.params.id,owner);
   if(!receipt)return reply.code(404).send({error:'Upload unavailable'});
   return reply.code(202).send({reviewId:receipt.reviewId,state:receipt.state});
  }catch(error){
   if(error instanceof ResumableUploadError){
    if(error.code==='conflict')return reply.code(409).send({error:'Upload is not ready for review'});
    if(error.code==='capacity')return reply.code(429).send({error:'Upload capacity reached'});
    if(error.code==='invalid')return reply.code(400).send({error:'Invalid upload'});
   }
   return reply.code(503).send({error:'Upload review unavailable'});
  }finally{busy=false;}
 });
}
