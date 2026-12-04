import type {FastifyInstance} from 'fastify';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/i;
type Cover = {bytes:Buffer;mime:'image/png'};

/**
 * Dormant: the supplied reader must use the shared artwork capacity
 * budget and exact expected-album witness. No artwork URL is accepted.
 */
export function registerDormantAlbumCoverRoute(app:FastifyInstance,read:(albumId:string,trackId:string)=>Promise<Cover|null>) {
 app.get<{Params:{albumId:string;trackId:string};Querystring:Record<string,unknown>}>(
  '/api/music/albums/:albumId/cover/:trackId',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff');
   const first=await app.authorization.requireMember(request);
   const expected=request.headers['x-expected-profile-id'];
   if(typeof expected!=='string'||expected.toLowerCase()!==first.profileId.toLowerCase())
    return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
   const {albumId,trackId}=request.params;
   const missing=()=>reply.code(404).send({error:'Album cover unavailable'});
   if(!uuid.test(albumId)||!uuid.test(trackId)||Object.keys(request.query).length)return missing();
   const image=await read(albumId.toLowerCase(),trackId.toLowerCase()).catch(()=>null);
   if(!image)return missing();
   const current=await app.authorization.requireMember(request);
   if(current.profileId.toLowerCase()!==first.profileId.toLowerCase())return missing();
   return reply.type('image/png').send(image.bytes);
  });
}
