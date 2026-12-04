import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Pool} from 'pg';
import {MusicError} from './playlists.js';
import {requireExpectedMusicProfile} from './profile-fence.js';
import {createStationFilter,decadeLabel,ezraPicksFor,type StationFilter} from './station-filters.js';
import type {FilterStationSeed,QueueItem} from './stations.js';

export type StationFilterPreview={items:QueueItem[];hasMore:boolean;coverage:{eligible:number;unknown:number;ambiguous:number}};
const unavailable=()=>new MusicError(503,'Rule stations are unavailable. Your saved rules are retained.');
/** Trusted composition only, after schema and actor qualification. No environment
 * or request can activate this reader. UTC must be explicitly labelled by caller. */
export class StationFilters {
 private readonly now:()=>Date;
 constructor(private readonly database:Pool,private readonly options:{timeZone:string;timeZoneSource:string;now?:()=>Date}){
  if(!options.timeZone||!options.timeZoneSource.trim())throw Error('Choose and label a station calendar time zone');
  ezraPicksFor(new Date(),options.timeZone);this.now=options.now??(()=>new Date());
 }
 async preview(input:unknown):Promise<StationFilterPreview>{
  const filter=createStationFilter(input);if(!filter)throw new MusicError(400,'Choose at least one valid era or genre');
  const years=filter.decades.flatMap(decade=>Array.from({length:10},(_,index)=>decade+index));
  try{
   // One statement binds counters and preview rows to the same complete current
   // generation. Only 26 projected matches are hydrated, never a catalog array.
   const {rows}=await this.database.query<QueueItem&{eligible:string;unknown:string;ambiguous:string}>(`WITH generation AS MATERIALIZED (
    SELECT g.generation,g.eligible,g.unknown,g.ambiguous FROM public.station_projection_state s
    JOIN public.station_projection_generations g ON g.generation=s.published_generation
     AND g.complete AND g.catalog_revision=s.catalog_revision AND g.policy_version=1 WHERE s.singleton
   ) SELECT g.eligible::text,g.unknown::text,g.ambiguous::text,p.* FROM generation g LEFT JOIN LATERAL (
    SELECT f.media_item_id AS "mediaItemId",m.effective_music_title AS title,a.name AS artist,b.title AS album,
      CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN (m.metadata->>'duration')::float8 ELSE NULL END AS duration
    FROM public.station_projection_current f JOIN public.media_items m ON m.id=f.media_item_id
    LEFT JOIN public.artists a ON a.id=m.artist_id LEFT JOIN public.albums b ON b.id=m.album_id
    WHERE f.generation=g.generation AND m.kind='track' AND m.availability='ready'
     ${years.length?'AND f.recording_year=ANY($1::int[])':"AND cardinality($1::int[])=0"}
     ${filter.genres.length?'AND f.genres && $2::text[]':"AND cardinality($2::text[])=0"}
    ORDER BY f.media_item_id LIMIT 26
   ) p ON true ORDER BY p."mediaItemId"`,[years,filter.genres]);
   const header=rows[0];if(!header)throw unavailable();
   const coverage={eligible:Number(header.eligible),unknown:Number(header.unknown),ambiguous:Number(header.ambiguous)};
   if(Object.values(coverage).some(value=>!Number.isSafeInteger(value)||value<0))throw unavailable();
   const items=rows.filter(row=>row.mediaItemId!==null).slice(0,25).map((row,position)=>({position,mediaItemId:row.mediaItemId,title:row.title,artist:row.artist,album:row.album,duration:row.duration}));
   return {items,hasMore:rows.length>25,coverage};
  }catch(error){if(error instanceof MusicError)throw error;throw unavailable();}
 }
 async shelves(){
  const offers=ezraPicksFor(this.now(),this.options.timeZone);
  const seed=(filter:StationFilter,preset?:FilterStationSeed['preset']):FilterStationSeed=>({kind:'filter',version:1,filter,...(preset?{preset}:{})});
  const decades:{label:string;seed:FilterStationSeed}[]=[],picks:{label:string;seed:FilterStationSeed}[]=[];
  // Published facts, not the current host year or unreviewed release tags.
  let years:{decade:number}[];
  try{years=(await this.database.query<{decade:number}>(`SELECT DISTINCT (recording_year/10)*10 AS decade FROM public.station_projection_current WHERE recording_year BETWEEN 1800 AND 2099 ORDER BY decade`)).rows;}catch{throw unavailable();}
  let coverage:StationFilterPreview['coverage']|undefined;
  for(const {decade} of years){const filter=createStationFilter({decades:[decade]});if(filter){const page=await this.preview(filter);coverage=page.coverage;if(page.items.length)decades.push({label:decadeLabel(decade)!,seed:seed(filter)});}}
  for(const pick of offers){const page=await this.preview(pick.filter);coverage=page.coverage;if(page.items.length)picks.push({label:pick.label,seed:seed(pick.filter,{id:pick.id,version:pick.version})});}
  // An empty current projection is valid. A missing/stale one is unavailable.
  if(!coverage)coverage=(await this.preview({genres:['christmas']})).coverage;
  return {contract:4 as const,version:1 as const,seedKinds:['filter'] as const,timeZone:this.options.timeZone,timeZoneSource:this.options.timeZoneSource,coverage,decades,picks};
 }
}
export function registerStationFilterRoutes(app:FastifyInstance,filters?:StationFilters):void{
 app.register(async routes=>{
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');
   const member=await app.authorization.requireMember(request);
   if(!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
   if(request.headers['x-ezra-station-contract']!=='4')return reply.code(409).send({error:'Refresh Ezra Audio to use rule stations.',code:'UPGRADE_REQUIRED'});
   if(Object.keys(request.query as object).length)throw new MusicError(400,'Invalid station filter input');
   if(!filters)throw unavailable();
  });
  routes.setErrorHandler((error,_request,reply)=>{if(error instanceof MusicError)return reply.code(error.statusCode).send({error:error.message});throw error;});
  routes.get('/api/music/station-filters',async()=>filters!.shelves());
  routes.post('/api/music/station-filters/preview',async(request:FastifyRequest)=>{
   const body=request.body;
   if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!('filter' in body))throw new MusicError(400,'Invalid station filter input');
   return filters!.preview(body.filter);
  });
 });
}
