import type {FastifyInstance} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import type {AudiobookBrowseRepository} from './audiobook-browse.js';
import type {AudiobookArtworkService} from './audiobook-artwork.js';
import {AudiobookProfileChanged,AudiobookRequestIdentity} from './request-identity.js';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function registerAudiobookRoutes(app:FastifyInstance,browse?:AudiobookBrowseRepository,artwork?:AudiobookArtworkService,requireProfile=false,isIndexing?:()=>boolean|Promise<boolean>,creditsEditing=false,matching=false){
 app.register(async routes=>{
  const identity=new AudiobookRequestIdentity();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const owner=(await app.authorization.requireMember(request)).profileId;
   if(requireProfile&&request.routeOptions.url!=='/api/audiobooks/:bookId/artwork'&&!requireExpectedMusicProfile(request,reply,owner))return reply;
   const expected=request.headers['x-expected-profile-id'];
   if(expected!==undefined&&(typeof expected!=='string'||expected.toLowerCase()!==owner.toLowerCase()))return reply.code(409).send({error:'Members session changed'});
   identity.bind(request,owner);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof AudiobookProfileChanged)return reply.code(409).send({error:error.message});
   if(error instanceof Error&&error.message==='INVALID_INPUT')return reply.code(400).send({error:'Invalid audiobook request'});
   return reply.code(503).send({error:'Audiobooks are temporarily unavailable'});
  });
  routes.get<{Querystring:{q?:string;limit?:string;cursor?:string}}>('/api/audiobooks',async request=>{
   const q=request.query;
   if(Object.keys(q).some(k=>!['q','limit','cursor'].includes(k))||q.limit!==undefined&&(typeof q.limit!=='string'||!/^\d{1,3}$/.test(q.limit))||q.q!==undefined&&typeof q.q!=='string'||q.cursor!==undefined&&typeof q.cursor!=='string')throw Error('INVALID_INPUT');
   const limit=q.limit===undefined?25:Number(q.limit);if(limit<1||limit>100)throw Error('INVALID_INPUT');
   if(!browse)throw Error('UNAVAILABLE');
   const owner=await identity.revalidate(app,request);
   const result=await browse.list(owner,{query:q.q,limit,cursor:q.cursor});
   if(!q.q?.trim()&&q.cursor===undefined&&result.items.length===0){
    // Never expose job identity, counts, paths or failure reasons to members.
    // A scan hint is optional; a status failure does not hide the shelf.
    try{if(await isIndexing?.())return {...result,catalogState:'indexing' as const};}catch{/* no verified hint */}
   }
   return result;
  });
  routes.get<{Params:{bookId:string}}>('/api/audiobooks/:bookId',async(request,reply)=>{
   if(!uuid.test(request.params.bookId))return reply.code(404).send({error:'Book unavailable'});
   if(!browse)throw Error('UNAVAILABLE');
   const member=await identity.revalidateMember(app,request);
   const book=await browse.get(member.profileId,request.params.bookId);
   if(!book)return reply.code(404).send({error:'Book unavailable'});
   const detail={...book,bookmarkCreateContract:'profile-create-id-v1' as const};
   return creditsEditing&&member.role==='admin'?{...detail,bookCreditsEditing:true as const,...(matching?{bookMatching:true as const}:{})}:detail;
  });
  routes.get<{Params:{bookId:string}}>('/api/audiobooks/:bookId/artwork',async(request,reply)=>{
   if(!uuid.test(request.params.bookId)||!artwork)return reply.code(404).send({error:'Artwork unavailable'});
   const image=await artwork.get(request.params.bookId);if(!image)return reply.code(404).send({error:'Artwork unavailable'});
   return reply.header('Content-Type',image.mime).header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'none'; sandbox").send(image.bytes);
  });
 });
}
