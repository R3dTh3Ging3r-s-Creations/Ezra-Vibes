import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {SuggestionError,type SuggestionInput,type SuggestionKind,type SuggestionRepository} from './suggestion-repository.js';
import type {AdminAccounts} from '../admin/admin-routes.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const kinds=['music','audiobook','podcast'] as const;
function fields(body:unknown,keys:string[],optional:string[]=[]):Record<string,unknown>{
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!keys.includes(key)&&!optional.includes(key))||!keys.every(k=>Object.hasOwn(body,k)))throw new SuggestionError('INVALID');
 return body as Record<string,unknown>;
}
function text(value:unknown,max:number,required=true):string{
 if(typeof value!=='string'||/[\u0000-\u001f\u007f]/.test(value)||value.length>max||(required&&!value.trim()))throw new SuggestionError('INVALID');
 return value.trim();
}
function input(body:Record<string,unknown>):SuggestionInput{
 if(!kinds.includes(body.kind as SuggestionKind))throw new SuggestionError('INVALID');
 let externalUrl:string|null=null;
 if(body.externalUrl!==null){
  const raw=text(body.externalUrl,2048);try{const parsed=new URL(raw);if(parsed.protocol!=='https:'||!parsed.hostname||parsed.username||parsed.password)throw Error();externalUrl=parsed.toString();if(externalUrl.length>2048)throw Error();}catch{throw new SuggestionError('INVALID');}
 }
 let tags:string[]|undefined;
 if(body.tags!==undefined){if(!Array.isArray(body.tags)||body.tags.length>16)throw new SuggestionError('INVALID');tags=body.tags.map(value=>text(value,80));if(new Set(tags.map(value=>value.toLowerCase())).size!==tags.length)throw new SuggestionError('INVALID');}
 return {kind:body.kind as SuggestionKind,category:text(body.category,80),title:text(body.title,200),source:text(body.source,200),externalUrl,rationale:text(body.rationale,1000,false),...(tags?{tags}:{})};
}
function noQuery(request:FastifyRequest){if(!request.query||typeof request.query!=='object'||Array.isArray(request.query)||Object.keys(request.query).length)throw new SuggestionError('INVALID');}
const validId=(value:unknown):value is string=>typeof value==='string'&&uuid.test(value);
const validRevision=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=1;
function cursor(value:unknown,ranking:'personalized'|'without-history'):{score:number;id:string}|undefined{
 if(value===undefined)return undefined;
 if(typeof value!=='string'||value.length>150||!/^[A-Za-z0-9_-]+$/.test(value))throw new SuggestionError('INVALID');
 try{const data=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
  if(data&&typeof data==='object'&&!Array.isArray(data)&&Object.keys(data).sort().join()==='id,interested'&&typeof data.interested==='boolean'&&validId(data.id))throw new SuggestionError('CURSOR_STALE');
  if(!data||typeof data!=='object'||Array.isArray(data)||!Number.isSafeInteger(data.score)||data.score<0||data.score>16||!validId(data.id))throw Error();
  const keys=Object.keys(data).sort().join();
  if(keys!=='id,score'&&(keys!=='id,ranking,score'||data.ranking!=='without-history'))throw Error();
  if((keys==='id,score'?'personalized':'without-history')!==ranking)throw new SuggestionError('CURSOR_STALE');
  return {score:data.score,id:data.id};
 }catch(error){if(error instanceof SuggestionError)throw error;throw new SuggestionError('INVALID');}
}
const inputKeys=['kind','category','title','source','externalUrl','rationale'];
type Params={Params:{id:string}};
export function registerSuggestionRoutes(app:FastifyInstance,repository?:SuggestionRepository,accounts?:AdminAccounts){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const owner=(await app.authorization.requireMember(request)).profileId;
   const expected=request.headers['x-expected-profile-id'];if(typeof expected!=='string'||expected.toLowerCase()!==owner.toLowerCase())return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
   owners.set(request,owner);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof SuggestionError){if(error.code==='INVALID')return reply.code(400).send({error:'Invalid suggestion request.'});if(error.code==='PROFILE_CHANGED')return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});if(error.code==='CURSOR_STALE')return reply.code(409).send({error:'Suggestions were updated. Return to the first page and try again.'});if(error.code==='CONFLICT')return reply.code(409).send({error:'Suggestion changed. Refresh and try again.'});if(error.code==='REQUEST_LIMIT')return reply.code(429).send({error:'The request list is full. Withdraw a request to make space or ask an administrator.'});if(error.code==='LIMIT')return reply.code(429).send({error:'The active suggestion catalog is full. An administrator can archive an item to free space.'});return reply.code(404).send({error:'Suggestion unavailable.'});}
   return reply.code(503).send({error:'Suggestions are temporarily unavailable.'});
  });
  const owner=(request:FastifyRequest)=>owners.get(request)!;
  const requireAdmin=async(request:FastifyRequest)=>{const admin=await app.authorization.requireAdmin(request);if(admin.profileId.toLowerCase()!==owner(request).toLowerCase())throw new SuggestionError('PROFILE_CHANGED');};
  const available=()=>{if(!repository)throw Error('Unavailable');return repository;};
  routes.get('/api/discovery/requests',async request=>{
   noQuery(request);return available().listRequests(owner(request));
  });
  routes.post('/api/discovery/requests',{bodyLimit:4096},async request=>{
   noQuery(request);
   const body=fields(request.body,['id','kind','title','category','notes']);
   if(!validId(body.id)||!kinds.includes(body.kind as SuggestionKind))throw new SuggestionError('INVALID');
   return available().submitRequest(owner(request),{id:body.id.toLowerCase(),kind:body.kind as SuggestionKind,title:text(body.title,200),category:text(body.category,80),notes:text(body.notes,500,false)});
  });
  routes.delete<Params>('/api/discovery/requests/:id',async(request,reply)=>{
   noQuery(request);if(!validId(request.params.id))throw new SuggestionError('UNAVAILABLE');
   await available().withdrawRequest(owner(request),request.params.id);return reply.code(204).send();
  });
  routes.get<{Querystring:{after?:string}}>('/api/admin/discovery-requests',async request=>{
   await requireAdmin(request);
   const query=request.query;
   if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>key!=='after'))throw new SuggestionError('INVALID');
   let after:{id:string;profile:string}|undefined;
   if(query.after!==undefined){
    if(typeof query.after!=='string'||query.after.length!==73)throw new SuggestionError('INVALID');
    const [id,profile]=query.after.split('.');
    if(!validId(id)||!validId(profile))throw new SuggestionError('INVALID');
    after={id,profile};
   }
   const page=await available().listAdminRequests(owner(request),after);
   const names=accounts?await accounts.list():[];const byId=new Map(names.map(item=>[item.profileId,item.displayName]));
   return {...page,items:page.items.map(item=>({...item,requesterName:byId.get(item.requesterProfileId)??'Member'}))};
  });
  routes.get<{Querystring:{kind?:string;category?:string;after?:string;ranking?:string}}>('/api/discovery/suggestions',async request=>{
   const query=request.query;if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>!['kind','category','after','ranking'].includes(key)))throw new SuggestionError('INVALID');
   if(query.kind!==undefined&&!kinds.includes(query.kind as SuggestionKind))throw new SuggestionError('INVALID');
   const category=query.category===undefined?undefined:text(query.category,80);
   if(query.ranking!==undefined&&query.ranking!=='without-history')throw new SuggestionError('INVALID');
   const ranking=query.ranking??'personalized';
   return available().list(owner(request),query.kind as SuggestionKind|undefined,category,cursor(query.after,ranking),ranking);
  });
  routes.put<Params>('/api/discovery/suggestions/:id/interest',{bodyLimit:4096},async request=>{
   noQuery(request);if(!validId(request.params.id))throw new SuggestionError('UNAVAILABLE');const body=fields(request.body,['interested']);
   if(typeof body.interested!=='boolean')throw new SuggestionError('INVALID');return available().setInterest(owner(request),request.params.id,body.interested);
  });
  routes.get<{Querystring:{after?:string;q?:string}}>('/api/admin/suggestions',async request=>{
   await requireAdmin(request);const query=request.query;
   if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>!['after','q'].includes(key))||(query.after!==undefined&&!validId(query.after)))throw new SuggestionError('INVALID');
   const search=query.q===undefined?undefined:text(query.q,80);
   return available().adminList(query.after,search);
  });
  routes.post('/api/admin/suggestions',{bodyLimit:8192},async(request,reply)=>{
   await requireAdmin(request);noQuery(request);return reply.code(201).send(await available().create(owner(request),input(fields(request.body,inputKeys,['tags']))));
  });
  routes.put<Params>('/api/admin/suggestions/:id',{bodyLimit:8192},async request=>{
   await requireAdmin(request);noQuery(request);if(!validId(request.params.id))throw new SuggestionError('UNAVAILABLE');
   const body=fields(request.body,[...inputKeys,'revision'],['tags']);if(!validRevision(body.revision))throw new SuggestionError('INVALID');
   return available().update(owner(request),request.params.id,input(body),body.revision);
  });
  routes.put<Params>('/api/admin/suggestions/:id/archive',{bodyLimit:4096},async request=>{
   await requireAdmin(request);noQuery(request);if(!validId(request.params.id))throw new SuggestionError('UNAVAILABLE');
   const body=fields(request.body,['archived','revision']);if(typeof body.archived!=='boolean'||!validRevision(body.revision))throw new SuggestionError('INVALID');
   return available().archive(owner(request),request.params.id,body.archived,body.revision);
  });
  routes.get<{Params:{id:string};Querystring:{after?:string}}>('/api/admin/suggestions/:id/interests',async request=>{
   await requireAdmin(request);if(!validId(request.params.id))throw new SuggestionError('UNAVAILABLE');const query=request.query;
   if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>key!=='after')||(query.after!==undefined&&!validId(query.after)))throw new SuggestionError('INVALID');
   const page=await available().interests(request.params.id,query.after);
   const names=accounts?await accounts.list():[];const byId=new Map(names.map(item=>[item.profileId,item.displayName]));
   return {...page,items:page.items.map(item=>({...item,displayName:byId.get(item.profileId)??`Profile ${item.profileId}`}))};
  });
 });
}
