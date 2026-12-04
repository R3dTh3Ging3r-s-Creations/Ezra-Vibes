import type {Pool} from 'pg';
import {ProviderSourceUnavailable,type createProviderSourceAccess} from './provider-source.js';
import {applyAcceptedProviderTitle} from './provider-title-application.js';
import {TitleSelectionError,type changeAppliedTitleSelection,type inspectAppliedTitleSelection} from './applied-title-selection-proposal.js';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {MetadataOverrideError,type MetadataOverrides,type MetadataTarget} from './manual-overrides.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parse(body:unknown,withValue:boolean):{target:MetadataTarget;field:'title'|'author';value?:string}{
 if(!body||typeof body!=='object'||Array.isArray(body))throw new MetadataOverrideError('INVALID');
 const v=body as Record<string,unknown>;
 if(Object.keys(v).sort().join()!==(withValue?'field,target,value':'field,target')||!v.target||typeof v.target!=='object'||Array.isArray(v.target))throw new MetadataOverrideError('INVALID');
 const t=v.target as Record<string,unknown>;let target:MetadataTarget;
 if(t.kind==='music_track'&&Object.keys(t).sort().join()==='kind,mediaItemId'&&typeof t.mediaItemId==='string'&&uuid.test(t.mediaItemId))target={kind:'music_track',mediaItemId:t.mediaItemId};
 else if(t.kind==='book'&&Object.keys(t).sort().join()==='bookId,kind'&&typeof t.bookId==='string'&&uuid.test(t.bookId))target={kind:'book',bookId:t.bookId};
 else if(t.kind==='chapter'&&Object.keys(t).sort().join()==='bookId,chapterId,kind'&&typeof t.bookId==='string'&&uuid.test(t.bookId)&&typeof t.chapterId==='string'&&uuid.test(t.chapterId))target={kind:'chapter',bookId:t.bookId,chapterId:t.chapterId};
 else throw new MetadataOverrideError('INVALID');
 if(v.field!=='title'&&(v.field!=='author'||target.kind!=='book'))throw new MetadataOverrideError('INVALID');
 if(withValue&&(typeof v.value!=='string'||(v.field==='title'&&!v.value.trim())||Array.from(v.value).length>1024||/[\u0000-\u001f\u007f]/.test(v.value)))throw new MetadataOverrideError('INVALID');
 return {target,field:v.field,value:withValue?v.value as string:undefined};
}
type BookFieldOperations=Pick<MetadataOverrides,'inspectBookField'|'changeBookField'>;
type MusicTitleOperations={
 inspect(actor:string,id:string):ReturnType<typeof inspectAppliedTitleSelection>;
 change(actor:string,id:string,revision:string,command:Parameters<typeof changeAppliedTitleSelection>[4]):ReturnType<typeof changeAppliedTitleSelection>;
};
const musicTitlePath='/api/admin/metadata/music-title/v1';
const musicTitleChangePath=musicTitlePath+'/change';
const providerApplicationPath=musicTitlePath+'/provider-application';
const bookFieldPath='/api/admin/metadata/book-field/v1';
const bookFieldChangePath=bookFieldPath+'/change';
function exactObject(value:unknown,keys:string){
 if(!value||typeof value!=='object'||Array.isArray(value))throw new MetadataOverrideError('INVALID');
 const object=value as Record<string,unknown>;
 if(Object.keys(object).sort().join()!==keys)throw new MetadataOverrideError('INVALID');
 return object;
}
export function registerMetadataRoutes(app:FastifyInstance,repo?:MetadataOverrides,bookFields?:BookFieldOperations,musicTitles?:MusicTitleOperations,database?:Pool){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request);
   if(Object.keys(request.query as object).length)throw new MetadataOverrideError('INVALID');
   if(request.method==='PUT'||request.method==='DELETE'||request.routeOptions.url===bookFieldPath||request.routeOptions.url===bookFieldChangePath||request.routeOptions.url===musicTitlePath||request.routeOptions.url===musicTitleChangePath||request.routeOptions.url===providerApplicationPath){
    const expected=request.headers['x-expected-profile-id'];
    if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
   }
   owners.set(request,admin.profileId);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof ProviderSourceUnavailable)return reply.code(503).send({error:'Verified provider title application is unavailable.'});
   if(error instanceof TitleSelectionError){
    const status={invalid:400,unavailable:404,forbidden:403,conflict:409}[error.code];
    return reply.code(status).send({error:status===409?'Music title changed. Reload before trying again':'Music title unavailable'});
   }
   if(error instanceof MetadataOverrideError&&error.code==='STALE_REVISION')return reply.code(409).send({error:'Metadata changed. Reload before trying again',code:error.code});
   if(error instanceof MetadataOverrideError)return reply.code(error.code==='TARGET_UNAVAILABLE'?404:error.code==='INVALID'?400:403).send({error:error.code==='TARGET_UNAVAILABLE'?'Metadata target unavailable':'Invalid metadata request'});
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
   if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'Invalid metadata request'});
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Metadata request too large'});
   return reply.code(503).send({error:'Metadata is temporarily unavailable'});
  });
  const checked=()=>{if(!repo)throw Error('Metadata unavailable');return repo;};
  const legacyFence=(target:MetadataTarget)=>{
   if(target.kind==='music_track')return musicTitles?{error:'Music editor update required',code:'MUSIC_TITLE_RELOAD_REQUIRED'}:null;
   return bookFields?{error:'Audiobook editor update required',code:'BOOK_FIELD_RELOAD_REQUIRED'}:null;
  };
  routes.post('/api/admin/metadata',async(request,reply)=>{const v=parse(request.body,false);const fence=legacyFence(v.target);if(fence)return reply.code(409).send(fence);return checked().effective(v.target,v.field);});
  routes.put('/api/admin/metadata',async(request,reply)=>{const v=parse(request.body,true);const fence=legacyFence(v.target);if(fence)return reply.code(409).send(fence);await checked().set(owners.get(request)!,v.target,v.field,v.value!);return reply.code(204).send();});
  routes.delete('/api/admin/metadata',async(request,reply)=>{const v=parse(request.body,false);const fence=legacyFence(v.target);if(fence)return reply.code(409).send(fence);await checked().clear(owners.get(request)!,v.target,v.field);return reply.code(204).send();});
  async function requireProviderApplication(){
   if(!musicTitles||!database||!app.hasDecorator('providerSourceAccess'))throw new ProviderSourceUnavailable();
   const access=app.getDecorator<ReturnType<typeof createProviderSourceAccess>>('providerSourceAccess');
   const installed=await database.query("SELECT to_regclass('applied_music_title_selections') IS NOT NULL AS ready");
   if(!installed.rows[0]?.ready)throw new ProviderSourceUnavailable();
   return {access,database};
  }
  routes.post(providerApplicationPath,{bodyLimit:2048},async(request,reply)=>{
   const cancellation=new AbortController(),cancel=()=>cancellation.abort();
   const disconnected=()=>{if(!reply.raw.writableEnded)cancel();};
   const requireConnected=()=>{
    if(request.raw.aborted||reply.raw.destroyed||reply.raw.closed)cancel();
    if(cancellation.signal.aborted)throw new ProviderSourceUnavailable();
   };
   // A completed POST body can outlive its response connection. Subscribe
   // before either preflight await and also reject an already closed response.
   request.raw.once('aborted',cancel);reply.raw.once('close',disconnected);
   try{
    requireConnected();
    const body=exactObject(request.body,'candidateId,candidateRevision,titleRevision');
    if(typeof body.candidateId!=='string'||!uuid.test(body.candidateId)||typeof body.candidateRevision!=='number'||!Number.isSafeInteger(body.candidateRevision)||body.candidateRevision<1||typeof body.titleRevision!=='string'||!/^[a-f0-9]{64}$/.test(body.titleRevision))throw new MetadataOverrideError('INVALID');
    const input={candidateId:body.candidateId,candidateRevision:body.candidateRevision,titleRevision:body.titleRevision};
    const {access,database:db}=await requireProviderApplication();
    requireConnected();
    // Resolve the binding from current trusted storage, never from client paths,
    // hashes or source IDs. The application rechecks it under its own locks.
    const binding=(await db.query<{mediaId:string;sourceId:string;contentHash:string}>(`
     SELECT c.media_item_id AS "mediaId",s.id AS "sourceId",c.content_hash AS "contentHash"
     FROM metadata_provider_candidates c JOIN media_items m ON m.id=c.media_item_id
     JOIN source_files s ON s.media_item_id=m.id AND s.present AND s.content_hash=c.content_hash
     JOIN source_metadata_snapshots t ON t.source_file_id=s.id AND t.content_hash=c.content_hash AND t.kind='track'
     WHERE c.id=$1 AND c.status='accepted' AND c.revision=$2 AND m.kind='track' AND m.availability='ready'
      AND m.content_sha256=c.content_hash ORDER BY s.id LIMIT 1`,[body.candidateId,body.candidateRevision])).rows[0];
    requireConnected();
    if(!binding)throw new TitleSelectionError('conflict');
    return await access.withVerifiedProviderSource(binding,cancellation.signal,lease=>applyAcceptedProviderTitle(db,owners.get(request)!,input,lease));
   }finally{request.raw.off('aborted',cancel);reply.raw.off('close',disconnected);}
  });
  if(musicTitles){
   routes.post(musicTitlePath,{bodyLimit:8192},async request=>{
    const body=exactObject(request.body,'target');
    const {target}=parse({target:body.target,field:'title'},false);
    if(target.kind!=='music_track')throw new MetadataOverrideError('INVALID');
    const {revision,projection,legacyProviderNeedsTransfer,selectedReceipt}=await musicTitles.inspect(owners.get(request)!,target.mediaItemId);
    return {revision,effective:projection.effective,afterClear:projection.afterClear,legacyProviderNeedsTransfer,tagged:projection.tagged,approvedProvider:projection.approvedProvider,correction:projection.correction,sourceState:projection.sourceState,selectedReceipt,providerSelectionAvailable:!!database&&app.hasDecorator('providerSourceAccess')};
   });
   routes.post(musicTitleChangePath,{bodyLimit:8192},async(request,reply)=>{
    const body=exactObject(request.body,'action,revision,target');
    const action=body.action;
    if(!action||typeof action!=='object'||!('kind' in action))throw new MetadataOverrideError('INVALID');
    if(typeof body.revision!=='string'||!/^[a-f0-9]{64}$/.test(body.revision))throw new MetadataOverrideError('INVALID');
    const {target}=parse({target:body.target,field:'title'},false);
    if(target.kind!=='music_track')throw new MetadataOverrideError('INVALID');
    let command:Parameters<typeof changeAppliedTitleSelection>[4];
    if(action.kind==='set-manual'){
     const setting=exactObject(action,'kind,value');const parsed=parse({target,field:'title',value:setting.value},true);
     command={kind:'set-manual',value:parsed.value!};
    }else if(action.kind==='clear-manual'){exactObject(action,'kind');command={kind:'clear-manual'};}
    else if(action.kind==='select'){
     const selection=exactObject(action,'kind,receiptId');if(typeof selection.receiptId!=='string'||!uuid.test(selection.receiptId))throw new MetadataOverrideError('INVALID');
     command={kind:'select',receiptId:selection.receiptId};
    }else if(action.kind==='withdraw'){exactObject(action,'kind');command={kind:'withdraw'};}
    else throw new MetadataOverrideError('INVALID');
    if(command.kind==='select'||command.kind==='withdraw')await requireProviderApplication();
    await musicTitles.change(owners.get(request)!,target.mediaItemId,body.revision,command);
    return reply.code(204).send();
   });
  }
  if(bookFields){
   routes.post(bookFieldPath,{bodyLimit:8192},async request=>{
    const parsed=parse(request.body,false);
    if(parsed.target.kind==='music_track')throw new MetadataOverrideError('INVALID');
    return bookFields.inspectBookField(parsed.target,parsed.field);
   });
   routes.post(bookFieldChangePath,{bodyLimit:8192},async(request,reply)=>{
    const body=exactObject(request.body,'action,field,revision,target');
    const action=body.action as {kind?:unknown}|null;
    if(typeof body.revision!=='string'||!/^[a-f0-9]{64}$/.test(body.revision))throw new MetadataOverrideError('INVALID');
    if(action?.kind!=='set'&&action?.kind!=='clear')throw new MetadataOverrideError('INVALID');
    const setting=action.kind==='set',command=exactObject(action,setting?'kind,value':'kind');
    const parsed=parse({target:body.target,field:body.field,...(setting?{value:command.value}:{})},setting);
    if(parsed.target.kind==='music_track')throw new MetadataOverrideError('INVALID');
    await bookFields.changeBookField(owners.get(request)!,parsed.target,parsed.field,body.revision,parsed.value??null);
    return reply.code(204).send();
   });
  }
 });
}
