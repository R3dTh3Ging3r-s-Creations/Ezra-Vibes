import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {AudiobookStateError,MAX_AUDIOBOOK_BOOKMARKS_PER_BOOK,type AudiobookProgressRepository} from './progress-repository.js';
import {AudiobookProfileChanged,AudiobookRequestIdentity} from './request-identity.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validPosition=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
function input(value:unknown,required:readonly string[],optional:readonly string[]=[]):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new AudiobookStateError('INVALID_INPUT');
 const data=value as Record<string,unknown>;
 if(required.some(key=>!Object.hasOwn(data,key))||Object.keys(data).some(key=>!required.includes(key)&&!optional.includes(key)))throw new AudiobookStateError('INVALID_INPUT');
 return data;
}
function noQuery(request:FastifyRequest){
 if(!request.query||typeof request.query!=='object'||Array.isArray(request.query)||Object.keys(request.query).length)throw new AudiobookStateError('INVALID_INPUT');
}
function noBody(request:FastifyRequest){if(request.body!==undefined)throw new AudiobookStateError('INVALID_INPUT');}
function chapterAndPosition(data:Record<string,unknown>){
 if(typeof data.chapterId!=='string'||!uuid.test(data.chapterId)||!validPosition(data.positionMs))throw new AudiobookStateError('INVALID_INPUT');
 return {chapterId:data.chapterId,positionMs:data.positionMs};
}

/** Personal ownership comes exclusively from the authenticated Members session. */
export function registerAudiobookStateRoutes(app:FastifyInstance,repository?:AudiobookProgressRepository,requireProfile=false){
 app.register(async routes=>{
  const identity=new AudiobookRequestIdentity();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const expected=request.headers['x-expected-profile-id'];
   const owner=(await app.authorization.requireMember(request)).profileId;
   if(requireProfile&&!requireExpectedMusicProfile(request,reply,owner))return reply;
   if(expected!==undefined&&(typeof expected!=='string'||expected.toLowerCase()!==owner.toLowerCase()))return reply.code(409).send({error:'Members session changed'});
   identity.bind(request,owner);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof AudiobookProfileChanged)return reply.code(409).send({error:error.message});
   if(error instanceof AudiobookStateError){
    if(error.code==='CHAPTER_UNAVAILABLE')return reply.code(404).send({error:'Chapter unavailable'});
    if(error.code==='BOOKMARK_CREATE_CONFLICT')return reply.code(409).send({error:'This bookmark action no longer matches an available saved bookmark.',code:'BOOKMARK_CREATE_CONFLICT'});
    if(error.code==='BOOKMARK_RECEIPT_LIMIT_REACHED')return reply.code(409).send({error:'No new bookmarks can be saved for this account. Contact an administrator.',code:'BOOKMARK_RECEIPT_LIMIT_REACHED'});
    if(error.code==='BOOKMARK_LIMIT_REACHED')return reply.code(409).send({error:'This book has reached the 10,000 bookmark limit.'});
    if(error.code==='STALE_PROGRESS')return reply.code(409).send({error:'Listening position changed on another device. Note your current position before reloading the saved position.'});
    if(error.code==='INVALID_INPUT'||error.code==='INVALID_BOOKMARK_ORDER')return reply.code(400).send({error:'Invalid audiobook request'});
   }
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
   if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'Invalid audiobook request'});
   if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Audiobook request too large'});
   return reply.code(503).send({error:'Audiobook state is temporarily unavailable'});
  });
  const available=()=>{if(!repository)throw Error('UNAVAILABLE');return repository;};
  routes.get<{Params:{bookId:string}}>('/api/audiobooks/:bookId/progress',async(request,reply)=>{
   const owner=await identity.revalidate(app,request);
   if(!uuid.test(request.params.bookId))return reply.code(404).send({error:'Book unavailable'});
   noQuery(request);noBody(request);
   return available().loadProgress(owner,request.params.bookId);
  });
  routes.put<{Params:{bookId:string}}>('/api/audiobooks/:bookId/progress',async(request,reply)=>{
   const owner=await identity.revalidate(app,request);
   if(!uuid.test(request.params.bookId))return reply.code(404).send({error:'Book unavailable'});
   noQuery(request);const data=input(request.body,['chapterId','positionMs','completed'],['expectedRevision']);
   const {chapterId,positionMs}=chapterAndPosition(data);
   if(typeof data.completed!=='boolean')throw new AudiobookStateError('INVALID_INPUT');
   if(data.expectedRevision!==undefined){
    if(!validPosition(data.expectedRevision))throw new AudiobookStateError('INVALID_INPUT');
    return available().saveVersionedProgress(owner,request.params.bookId,chapterId,positionMs,data.completed,data.expectedRevision);
   }
   return available().saveProgress(owner,request.params.bookId,chapterId,positionMs,data.completed);
  });
  routes.get<{Params:{bookId:string}}>('/api/audiobooks/:bookId/bookmarks',async(request,reply)=>{
   const owner=await identity.revalidate(app,request);
   if(!uuid.test(request.params.bookId))return reply.code(404).send({error:'Book unavailable'});
   noQuery(request);noBody(request);
   return available().listBookmarks(owner,request.params.bookId);
  });
  routes.post<{Params:{bookId:string}}>('/api/audiobooks/:bookId/bookmarks',async(request,reply)=>{
   const owner=await identity.revalidate(app,request);
   if(!uuid.test(request.params.bookId))return reply.code(404).send({error:'Book unavailable'});
   noQuery(request);const data=input(request.body,['chapterId','positionMs'],['label','createId']);
   const {chapterId,positionMs}=chapterAndPosition(data),label=data.label===undefined?'':data.label;
   if(typeof label!=='string'||label.includes('\0')||Array.from(label).length>1024)throw new AudiobookStateError('INVALID_INPUT');
   if(data.createId!==undefined&&(typeof data.createId!=='string'||!uuid.test(data.createId)))throw new AudiobookStateError('INVALID_INPUT');
   // Preserve the legacy call contract; explicit create identities opt into the
   // durable receipt path after the same auth/grant/expected-profile checks.
   const created=data.createId===undefined?await available().createBookmark(owner,request.params.bookId,chapterId,positionMs,label):await available().createBookmark(owner,request.params.bookId,chapterId,positionMs,label,data.createId);
   return reply.code(201).send(created);
  });
  routes.delete<{Params:{bookId:string;bookmarkId:string}}>('/api/audiobooks/:bookId/bookmarks/:bookmarkId',async(request,reply)=>{
   const owner=await identity.revalidate(app,request);
   if(!uuid.test(request.params.bookId)||!uuid.test(request.params.bookmarkId))return reply.code(404).send({error:'Bookmark unavailable'});
   noQuery(request);noBody(request);
   if(!await available().deleteBookmark(owner,request.params.bookId,request.params.bookmarkId))return reply.code(404).send({error:'Bookmark unavailable'});
   return reply.code(204).send();
  });
  routes.put<{Params:{bookId:string}}>('/api/audiobooks/:bookId/bookmarks/order',async(request,reply)=>{
   const owner=await identity.revalidate(app,request);
   if(!uuid.test(request.params.bookId))return reply.code(404).send({error:'Book unavailable'});
   noQuery(request);const data=input(request.body,['bookmarkIds']);
   if(!Array.isArray(data.bookmarkIds)||data.bookmarkIds.length>MAX_AUDIOBOOK_BOOKMARKS_PER_BOOK||data.bookmarkIds.some(value=>typeof value!=='string'||!uuid.test(value))||new Set(data.bookmarkIds.map(value=>value.toLowerCase())).size!==data.bookmarkIds.length)throw new AudiobookStateError('INVALID_BOOKMARK_ORDER');
   await available().reorderBookmarks(owner,request.params.bookId,data.bookmarkIds);
   return reply.code(204).send();
  });
 });
}
