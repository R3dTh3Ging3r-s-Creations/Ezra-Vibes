import type {FastifyInstance} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {EditionCreditsError} from './edition-credits.js';
import type {AudiobookMatchPreview} from './audiobook-match-preview.js';

const path='/api/admin/audiobooks/:bookId/match-preview';
const bookIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type FindAudiobookMatchPreview=(id:string)=>Promise<AudiobookMatchPreview>;

export function registerAudiobookMatchPreviewRoutes(app:FastifyInstance,preview?:FindAudiobookMatchPreview){
 if(!preview)return;
 app.register(async routes=>{
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof EditionCreditsError&&error.code==='UNAVAILABLE')return reply.code(404).send({error:'No verified recording available'});
   return reply.code(503).send({error:'Audiobook match preview temporarily unavailable'});
  });
  routes.get<{Params:{bookId:string}}>(path,async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const admin=await app.authorization.requireAdmin(request);
   if(!requireExpectedMusicProfile(request,reply,admin.profileId))return reply;
   if(!bookIdPattern.test(request.params.bookId)||Object.keys(request.query as object).length)
    return reply.code(400).send({error:'Invalid audiobook match preview request'});
   const result=await preview(request.params.bookId.toLowerCase());
   const current=await app.authorization.requireAdmin(request);
   if(current.profileId!==admin.profileId)return reply.code(409).send({code:'PROFILE_CHANGED',error:'Members session changed'});
   return result;
  });
 });
}
