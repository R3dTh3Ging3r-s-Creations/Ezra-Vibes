import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { MusicError,isUuid } from './playlists.js';
import { requireExpectedMusicProfile } from './profile-fence.js';
import type { SavedStations } from './saved-stations.js';
import { normalizeSeed,NoStationTracksError,type StationService } from './stations.js';

const path='/api/music/saved-stations';
type Params={Params:{id:string}};
function fields(input:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==keys.length||!keys.every(key=>Object.hasOwn(input,key)))throw new MusicError(400,'Invalid saved station input');
  return input as Record<string,unknown>;
}
export function registerSavedStationRoutes(app:FastifyInstance,saved:SavedStations,stations:Pick<StationService,'start'>):void{
  app.register(async routes=>{
    const owners=new WeakMap<FastifyRequest,string>();
    routes.addHook('onRequest',async(request,reply)=>{
      reply.header('Cache-Control','private, no-store');
      const member=await app.authorization.requireMember(request);
      if(!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
      if(Object.keys(request.query as object).length)throw new MusicError(400,'Invalid saved station input');
      owners.set(request,member.profileId);
    });
    routes.setErrorHandler((error,_request,reply)=>{
      if(error instanceof NoStationTracksError)return reply.code(error.statusCode).send({error:error.message,code:error.code});
      if(error instanceof MusicError)return reply.code(error.statusCode).send({error:error.message});
      throw error;
    });
    const owner=(request:FastifyRequest)=>owners.get(request)!;
    const id=(value:string)=>{if(!isUuid(value))throw new MusicError(404,'Saved station not found');return value.toLowerCase();};
    const capable=(request:FastifyRequest,reply:FastifyReply,seed:unknown)=>{if(normalizeSeed(seed).seed.kind==='filter'&&request.headers['x-ezra-station-contract']!=='4'){reply.code(409).send({error:'Refresh Ezra Audio to use rule stations.',code:'UPGRADE_REQUIRED'});return false;}return true;};
    routes.get(path,async(request,reply)=>{const items=await saved.list(owner(request));if(items.some(item=>!capable(request,reply,item.seed)))return reply;return {items};});
    routes.post(path,async(request,reply)=>{
      const {name,origin,seed}=fields(request.body,['name','origin','seed']);
      if(!capable(request,reply,seed))return reply;
      const result=await saved.save(owner(request),{name,origin,seed});
      return reply.code(result.created?201:200).send(result.card);
    });
    routes.patch<Params>(path+'/:id',async(request,reply)=>{
      const body=request.body;if(body&&typeof body==='object'&&'seed' in body){const {name,seed}=fields(body,['name','seed']);if(!capable(request,reply,seed))return reply;return saved.edit(owner(request),id(request.params.id),{name,seed});}
      return saved.rename(owner(request),id(request.params.id),fields(body,['name']).name);
    });
    routes.delete<Params>(path+'/:id',async(request,reply)=>{
      await saved.remove(owner(request),id(request.params.id));
      return reply.send({removed:true});
    });
    routes.post<Params>(path+'/:id/start',async(request,reply)=>{
      fields(request.body,[]);
      const seed=await saved.seedForStart(owner(request),id(request.params.id));
      if(!capable(request,reply,seed))return reply;
      const bounded=['3','4'].includes(String(request.headers['x-ezra-station-contract']));
      const exhausted=bounded||request.headers['x-ezra-station-contract']==='2';
      return reply.code(201).send(await stations.start(owner(request),seed,exhausted,bounded));
    });
  });
}
