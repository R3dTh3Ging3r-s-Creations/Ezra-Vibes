import type {PoolClient} from 'pg';
import type {MediaRepository} from '../../db/repositories/media-repository.js';
import {MusicError} from './playlists.js';
import {chooseCandidate,positiveVoteWeight,STATION_SHORTLIST_LIMIT,type RankedCandidate} from './station-ranking.js';
import type {StationSeed} from './stations.js';

const limit=STATION_SHORTLIST_LIMIT;
// These are admission bounds, not a claim that PostgreSQL work is constant.
const statementMs=100,workMs=1_500,tempKiB=256,workKiB=4_096;
const unavailableCodes=new Set(['57014','55P03','42P01','42501','42703','53400']);
class StationBudget extends Error {}
export interface StationScoreRow {id:string;base:number;upAt:Date|null;recent:boolean}
type LockedTrack=NonNullable<Awaited<ReturnType<MediaRepository['lockStationTrack']>>>;
type Result={outcome:'no-candidates'|'winner-changed'|'unavailable'}|{outcome:'locked';track:LockedTrack};

class TopCounts {
 private readonly counts=new Map<number,number>();
 add(score:number){
  const count=this.counts.get(score);
  if(count!==undefined){this.counts.set(score,count+1);return;}
  if(this.counts.size===limit){
   const floor=Math.min(...this.counts.keys());
   if(score<floor)return;
   this.counts.delete(floor);
  }
  this.counts.set(score,1);
 }
 cutoff(){
  let slots=limit,cutoff:number|undefined,count=0;
  for(const [score,frequency] of [...this.counts].sort(([a],[b])=>b-a)){
   cutoff=score;count=frequency;
   if(frequency>=slots)return {cutoff,slots,count,expected:limit};
   slots-=frequency;
  }
  return {cutoff,slots:count,count,expected:limit-slots};
 }
}

/** replay must read the same immutable snapshot in canonical UUID order.
 * Only score counts and at most 25 shortlisted IDs survive a streamed page.
 * Decay remains JavaScript binary64, exactly as in the legacy ranker. */
export async function rankStationSnapshot({replay,now,random}:{
 replay:()=>AsyncIterable<readonly StationScoreRow[]>;now:Date;random:()=>number;
}):Promise<RankedCandidate[]>{
 const scan=async(accept:(row:StationScoreRow,score:number)=>void)=>{
  let previous:string|undefined;
  for await(const page of replay())for(const row of page){
   if(previous!==undefined&&row.id<=previous)throw Error('Station snapshot must be uniquely UUID ordered');
   previous=row.id;
   const score=row.base+(row.upAt===null?0:positiveVoteWeight(now,row.upAt));
   if(!Number.isFinite(score))throw Error('Invalid station snapshot score');
   accept(row,score);
  }
 };
 const fresh=new TopCounts(),old=new TopCounts();
 let anyFresh=false;
 await scan((row,score)=>{if(row.recent)old.add(score);else{anyFresh=true;fresh.add(score);}});
 const {cutoff,slots,count,expected}=(anyFresh?fresh:old).cutoff();
 if(cutoff===undefined)return [];
 let indices:Set<number>|undefined;
 if(count>slots){
  indices=new Set();
  const swaps=new Map<number,number>();
  for(let i=0;i<slots;i++){
   const j=i+Math.floor(random()*(count-i));
   indices.add(swaps.get(j)??j);
   swaps.set(j,swaps.get(i)??i);
  }
 }
 let seen=0;
 const chosen:RankedCandidate[]=[];
 await scan((row,score)=>{
  if(row.recent===anyFresh||score<cutoff)return;
  if(score===cutoff){
   const ordinal=seen++;
   if(seen>count)throw Error('Station snapshot changed during replay');
   if(indices&&!indices.has(ordinal))return;
  }
  if(chosen.length===limit)throw Error('Station snapshot changed during replay');
  chosen.push({track:{id:row.id,kind:'track',availability:'ready',artistId:null,metadata:null},score});
 });
 if(seen!==count||chosen.length!==expected)throw Error('Station snapshot changed during replay');
 return chosen.sort((a,b)=>b.score-a.score||(a.track.id<b.track.id?-1:a.track.id>b.track.id?1:0));
}

function snapshotQuery(seed:StationSeed):string{
 const artist=seed.kind==='artist';
 if(seed.kind==='filter')return `WITH generation AS MATERIALIZED (
  SELECT g.generation,g.catalog_revision FROM public.station_projection_state s
  JOIN public.station_projection_generations g ON g.generation=s.published_generation
   AND g.complete AND g.catalog_revision=s.catalog_revision AND g.policy_version=1 WHERE s.singleton
 ),catalog AS MATERIALIZED (
  SELECT f.media_item_id AS id FROM public.station_projection_facts f JOIN generation g ON f.generation=g.generation
   AND f.catalog_revision=g.catalog_revision AND f.policy_version=1
  JOIN public.media_items m ON m.id=f.media_item_id AND m.kind='track' AND m.availability='ready'
  WHERE ${seed.filter.decades.length?'f.recording_year=ANY($4::int[])':'cardinality($4::int[])=0'}
   AND ${seed.filter.genres.length?'f.genres && $5::text[]':'cardinality($5::text[])=0'}
 ),recent AS MATERIALIZED (
  SELECT media_item_id FROM public.station_queue WHERE session_id=$3 ORDER BY position DESC LIMIT 10
 ) SELECT true AS header,EXISTS(SELECT 1 FROM generation) AS admitted,
  NULL::uuid AS id,0::int AS base,NULL::timestamptz AS "upAt",false AS recent
 UNION ALL SELECT false,true,m.id,0::int,CASE WHEN f.vote='up' THEN f.updated_at END,
  EXISTS(SELECT 1 FROM recent r WHERE r.media_item_id=m.id)
 FROM catalog m LEFT JOIN public.station_feedback f ON f.owner_profile_id=$1 AND f.seed_key=$2 AND f.media_item_id=m.id
 WHERE f.vote IS DISTINCT FROM 'down' ORDER BY header DESC,id`;

 const catalog=artist?`catalog AS MATERIALIZED (
  SELECT id,artist_id FROM public.media_items WHERE kind='track' AND availability='ready'
 )`:`generation AS MATERIALIZED (
  SELECT g.generation,g.catalog_revision FROM public.station_projection_state s
  JOIN public.station_projection_generations g ON g.generation=s.published_generation
   AND g.complete AND g.catalog_revision=s.catalog_revision AND g.policy_version=1 WHERE s.singleton
 ),catalog AS MATERIALIZED (
  SELECT m.id,m.artist_id,f.genres,COALESCE(c.mood_key,s.mood_key,f.baseline_mood) AS mood
  FROM public.media_items m CROSS JOIN generation g
  JOIN public.station_projection_facts f ON f.generation=g.generation AND f.media_item_id=m.id
   AND f.catalog_revision=g.catalog_revision AND f.policy_version=1
  LEFT JOIN public.track_mood_corrections c ON c.media_item_id=m.id AND c.owner_profile_id=$1
  LEFT JOIN public.track_mood_consensus s ON s.media_item_id=m.id
  WHERE m.kind='track' AND m.availability='ready'
 ),refs AS MATERIALIZED (
  SELECT m.* FROM catalog m WHERE ${seed.kind==='playlist'?`EXISTS(
   SELECT 1 FROM public.playlist_items p WHERE p.playlist_id=$4::uuid AND p.media_item_id=m.id)`:'m.mood=$4'}
 ),reference_artists AS MATERIALIZED (SELECT DISTINCT artist_id FROM refs WHERE artist_id IS NOT NULL),
 reference_genres AS MATERIALIZED (SELECT DISTINCT unnest(genres) AS genre FROM refs),
 genre_overlap AS MATERIALIZED (
  SELECT m.id,2*LEAST(2,count(*)::int) AS points FROM catalog m
  CROSS JOIN LATERAL unnest(m.genres) AS candidate_genre(value)
  JOIN reference_genres r ON r.genre=candidate_genre.value GROUP BY m.id
 )`;
 const genrePoints='COALESCE(overlap.points,0)';
 const base=artist?'CASE WHEN m.artist_id=$4::uuid THEN 4 ELSE 0 END':seed.kind==='playlist'?`(CASE WHEN member.id IS NOT NULL THEN 6 ELSE 0 END)
  +(CASE WHEN affinity.artist_id IS NOT NULL THEN 3 ELSE 0 END)+${genrePoints}`:
  `(CASE WHEN m.mood=$4 THEN 4 ELSE 0 END)+${genrePoints}`;
 // The header and all scores share the cursor's single admitted snapshot.
 // A stale generation is unavailable even when the catalog itself is empty.
 return `WITH ${catalog},recent AS MATERIALIZED (
  SELECT media_item_id FROM public.station_queue WHERE session_id=$3 ORDER BY position DESC LIMIT 10
 )
 SELECT true AS header,${artist?'true':'EXISTS(SELECT 1 FROM generation)'} AS admitted,
  NULL::uuid AS id,0::int AS base,NULL::timestamptz AS "upAt",false AS recent
 UNION ALL
 SELECT false,true,m.id,(${base})::int AS base,
  CASE WHEN f.vote='up' THEN f.updated_at END AS "upAt",
  EXISTS(SELECT 1 FROM recent r WHERE r.media_item_id=m.id) AS recent
 FROM catalog m ${artist?'':`LEFT JOIN genre_overlap overlap ON overlap.id=m.id ${seed.kind==='playlist'?'LEFT JOIN refs member ON member.id=m.id LEFT JOIN reference_artists affinity ON affinity.artist_id=m.artist_id':''}`}
 LEFT JOIN public.station_feedback f
  ON f.owner_profile_id=$1 AND f.seed_key=$2 AND f.media_item_id=m.id
 WHERE f.vote IS DISTINCT FROM 'down' ORDER BY header DESC,id`;
}

/** Dormant trusted-server dependency. The caller owns the profile/session
 * transaction. Refusal never permits a catalog-array fallback. A post-draw
 * failure propagates, so neither the service nor this scope can reroll it. */
export async function rankAndLockStationBounded(client:PoolClient,input:{
 owner:string;session:string;seed:StationSeed;seedKey:string;now:Date;random:()=>number;
 lockWinner:(id:string)=>ReturnType<MediaRepository['lockStationTrack']>;
}):Promise<Result>{
 if(input.seed.kind==='playlist'){
  // Keep the existing owner check and serialization with playlist edits,
  // without reading the playlist's entire membership into Node.
  const playlist=await client.query('SELECT id FROM public.playlists WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE',[input.seed.playlistId,input.owner]);
  if(!playlist.rowCount)throw new MusicError(404,'Playlist not found');
 }
 await client.query('SAVEPOINT ezra_station_rank_scope');
 let drew=false,passes=0;
 const deadline=performance.now()+workMs;
 const budget=()=>{if(performance.now()>=deadline)throw new StationBudget('Station snapshot work budget exhausted');};
 const draw=()=>{drew=true;return input.random();};
 try{
  const settings=(await client.query<{name:string;value:number}>("SELECT name,setting::int AS value FROM pg_settings WHERE name IN ('statement_timeout','temp_file_limit','work_mem')")).rows;
  const limits=new Map(settings.map(setting=>[setting.name,setting.value]));
  const previous=limits.get('statement_timeout'),temp=limits.get('temp_file_limit'),memory=limits.get('work_mem');
  if(previous===undefined||temp===undefined||memory===undefined||!Number.isSafeInteger(previous)||previous<0||
   !Number.isSafeInteger(temp)||temp< -1||!Number.isSafeInteger(memory)||memory<64)throw new StationBudget('Cannot qualify station resource settings');
  await client.query("SELECT set_config('statement_timeout',$1,true),set_config('temp_file_limit',$2,true),set_config('work_mem',$3,true)",
   [String(previous===0?statementMs:Math.min(previous,statementMs)),String(temp<0?tempKiB:Math.min(temp,tempKiB)),String(Math.min(memory,workKiB))]);
  budget();
  const value=input.seed.kind==='artist'?input.seed.artistId:input.seed.kind==='playlist'?input.seed.playlistId:input.seed.kind==='mood'?input.seed.moodKey:input.seed.filter.decades.flatMap(decade=>Array.from({length:10},(_,index)=>decade+index));
  await client.query(`DECLARE ezra_station_rank SCROLL CURSOR FOR ${snapshotQuery(input.seed)}`,[input.owner,input.seedKey,input.session,value,...(input.seed.kind==='filter'?[input.seed.filter.genres]:[])]);
  const replay=async function*(){
   budget();
   if(++passes===2)await client.query('MOVE ABSOLUTE 0 FROM ezra_station_rank');
   let read=0,header=false;
   while(true){
    budget();
    const {rows}=await client.query<{header:boolean;admitted:boolean;id:string|null;base:number;upAt:Date|null;recent:boolean}>('FETCH FORWARD 25 FROM ezra_station_rank');
    budget();
    const page:StationScoreRow[]=[];
    for(const row of rows){
     if(row.header){
      if(header||read)throw Error('Invalid station admission header');
      header=true;
      if(!row.admitted)throw new StationBudget('Current station projection unavailable');
     }else{
      if(!header||row.id===null)throw Error('Invalid station snapshot row');
      read++;
      page.push({id:row.id,base:row.base,upAt:row.upAt,recent:row.recent});
     }
    }
    if(!rows.length)break;
    yield page;
   }
   if(!header)throw Error('Missing station admission header');
  };
  const ranked=await rankStationSnapshot({replay,now:input.now,random:draw});
  await client.query('CLOSE ezra_station_rank');
  budget();
  // Restore the caller's budget before acquiring the authoritative winner
  // lock. No portal or temporary selection settings reach that lock.
  await client.query("SELECT set_config('statement_timeout',$1,true),set_config('temp_file_limit',$2,true),set_config('work_mem',$3,true)",
   [String(previous),String(temp),String(memory)]);
  let result:Result={outcome:'no-candidates'};
  if(ranked.length){
   const winner=chooseCandidate(ranked,draw);
   const track=await input.lockWinner(winner.id);
   result=track?{outcome:'locked',track}:{outcome:'winner-changed'};
  }
  await client.query('RELEASE SAVEPOINT ezra_station_rank_scope');
  return result;
 }catch(error){
  await client.query('ROLLBACK TO SAVEPOINT ezra_station_rank_scope');
  await client.query('RELEASE SAVEPOINT ezra_station_rank_scope');
  const code=error instanceof Error&&'code' in error?error.code:undefined;
  if(!drew&&(error instanceof StationBudget||(typeof code==='string'&&unavailableCodes.has(code))))return {outcome:'unavailable'};
  throw error;
 }
}
