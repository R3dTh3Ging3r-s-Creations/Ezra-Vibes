import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {PublicationRequestError,type PublicationRequests} from './publication-requests.js';

export type PublicationRequestRoutes={
 publicOrigin:string;
 store:Pick<PublicationRequests,'request'|'status'|'approvedFingerprint'>;
};

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha=/^[a-f0-9]{64}$/;
const base='/api/admin/uploads/publication-requests';
const invalid=()=>new PublicationRequestError('invalid');

export function registerPublicationRequestRoutes(app:FastifyInstance,options:PublicationRequestRoutes){
 const publicOrigin=new URL(options.publicOrigin);
 if(publicOrigin.origin!==options.publicOrigin||!['https:','http:'].includes(publicOrigin.protocol))throw Error('Exact publication request origin is required');
 app.register(async routes=>{
  const actorByRequest=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const actor=(await app.authorization.requireAdmin(request)).profileId;
   const expected=request.headers['x-expected-profile-id'];
   if(typeof expected!=='string'||expected!==actor)return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   actorByRequest.set(request,actor);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   const code=error instanceof PublicationRequestError?{invalid:400,forbidden:403,conflict:409}[error.code]:503;
   return reply.code(code).send({error:'Publication request unavailable'});
  });
  routes.get(base+'/availability',async request=>{
   if(Object.keys(request.query as object).length)throw invalid();
   return {requestsEnabled:true};
  });
  routes.get<{Params:{kind:string;id:string}}>(base+'/approval/:kind/:id',async(request,reply)=>{
   const {kind,id}=request.params;
   if(Object.keys(request.query as object).length||(kind!=='track'&&kind!=='audiobook')||!uuid.test(id))throw invalid();
   const actor=actorByRequest.get(request)!;
   const fingerprint=await options.store.approvedFingerprint(actor,actor,kind,id);
   if(!fingerprint)return reply.code(404).send({error:'Approved upload unavailable'});
   return {kind,reviewId:id,fingerprint};
  });
  routes.get<{Params:{id:string}}>(base+'/:id',async(request,reply)=>{
   const {id}=request.params;
   if(Object.keys(request.query as object).length||!uuid.test(id))throw invalid();
   const actor=actorByRequest.get(request)!;
   const row=await options.store.status(actor,actor,id);
   if(!row)return reply.code(404).send({error:'Publication request unavailable'});
   return publicStatus(row);
  });
  routes.post(base,async(request,reply)=>{
   const fetchSite=request.headers['sec-fetch-site'];
   if(request.headers.origin!==publicOrigin.origin||fetchSite!==undefined&&fetchSite!=='same-origin')
    return reply.code(403).send({error:'Request origin denied'});
   const candidate=request.body;
   if(Object.keys(request.query as object).length||!candidate||typeof candidate!=='object'||Array.isArray(candidate)||
    Object.keys(candidate).length!==4)throw invalid();
   const {id,kind,reviewId,fingerprint}=candidate as Record<string,unknown>;
   if(typeof id!=='string'||!uuid.test(id)||(kind!=='track'&&kind!=='audiobook')||
    typeof reviewId!=='string'||!uuid.test(reviewId)||typeof fingerprint!=='string'||!sha.test(fingerprint))throw invalid();
   const actor=actorByRequest.get(request)!;
   const row=await options.store.request({id,kind,reviewId,fingerprint,requesterId:actor,expectedProfile:actor});
   return reply.code(row.state==='requested'||row.state==='admitted'?202:200).send(publicStatus(row));
  });
 });
}

function publicStatus(row:NonNullable<Awaited<ReturnType<PublicationRequests['status']>>>){
 return {id:row.id,kind:row.kind,reviewId:row.reviewId,state:row.state,catalogId:row.catalogId};
}
