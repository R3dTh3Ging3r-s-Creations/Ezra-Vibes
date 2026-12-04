import type {FastifyInstance} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {AudiobookProfileChanged,AudiobookRequestIdentity} from './request-identity.js';
import {invalidShelf,type AudiobookBookshelf,type ShelfOptions} from './bookshelf-repository.js';

function values(query:unknown,allowed:readonly string[]):Record<string,string>{
 if(!query||typeof query!=='object'||Array.isArray(query))throw invalidShelf();
 for(const [key,value] of Object.entries(query))if(!allowed.includes(key)||typeof value!=='string'||value.includes('\0'))throw invalidShelf();
 return query as Record<string,string>;
}
function browseOptions(query:unknown):ShelfOptions{
 const options=values(query,['q','sort','category','genre','cursor','limit']);
 const {q='',sort='title',category,genre,cursor,limit='24'}=options;
 if(q.length>200||(sort!=='title'&&sort!=='author')||
   category!==undefined&&category!=='fiction'&&category!=='nonfiction'||
   genre!==undefined&&(!genre.trim()||genre.length>160||/[\x00-\x1f\x7f]/u.test(genre))||
   cursor!==undefined&&(!cursor||cursor.length>4096||!/^[\w-]+$/.test(cursor))||
   !/^\d{1,2}$/.test(limit)||Number(limit)<1||Number(limit)>48)throw invalidShelf();
 return {q:q.trim(),sort,category:category??null,genre:genre?.trim().toLowerCase()??null,cursor:cursor??null,limit:Number(limit)};
}
export function registerAudiobookBookshelfRoutes(app:FastifyInstance,shelf?:AudiobookBookshelf){
 if(!shelf)return;
 app.register(async routes=>{
  const identity=new AudiobookRequestIdentity();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const owner=(await app.authorization.requireMember(request)).profileId;
   if(!requireExpectedMusicProfile(request,reply,owner))return reply;
   identity.bind(request,owner);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof AudiobookProfileChanged)return reply.code(409).send({error:error.message,code:'PROFILE_CHANGED'});
   if(error instanceof Error&&error.message==='INVALID_BOOKSHELF_INPUT')return reply.code(400).send({error:'Invalid audiobook bookshelf request'});
   return reply.code(503).send({error:'Audiobook bookshelf is temporarily unavailable'});
  });
  routes.get('/api/audiobooks/bookshelf/v1/browse',async request=>{
   const options=browseOptions(request.query), owner=await identity.revalidate(app,request);
   const result=await shelf.browse(owner,options);
   await identity.revalidate(app,request);
   return result;
  });
  routes.get('/api/audiobooks/bookshelf/v1/home',async request=>{
   const {personalize='false'}=values(request.query,['personalize']);
   if(personalize!=='true'&&personalize!=='false')throw invalidShelf();
   const owner=await identity.revalidate(app,request);
   const result=await shelf.home(owner,personalize==='true');
   await identity.revalidate(app,request);
   return result;
  });
 });
}
