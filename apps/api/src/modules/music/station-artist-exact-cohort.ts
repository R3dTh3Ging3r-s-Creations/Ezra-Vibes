import type {Pool,PoolClient} from 'pg';
import {MusicError} from './playlists.js';
import type {MediaRepository,StationTrack} from '../../db/repositories/media-repository.js';
import {chooseCandidate,positiveVoteWeight,STATION_SHORTLIST_LIMIT,type RankedCandidate,type StationFeedback} from './station-ranking.js';

const feedbackLimit=128,recentLimit=10,statementMs=100,workMs=1_500;
const tempKiB=256,workMemKiB=4_096;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const preDrawErrors=new Set(['42883','42501','3F000','57014','55P03','53400']);
class Unavailable extends Error {}
type Locked=NonNullable<Awaited<ReturnType<MediaRepository['lockStationTrack']>>>;
type Result={outcome:'unavailable'|'no-candidates'|'winner-changed'}|{outcome:'locked';track:Locked};
type Input={artistId:string;now:Date;feedback:readonly StationFeedback[];recent?:ReadonlySet<string>;random:()=>number;lockWinner:(id:string)=>ReturnType<MediaRepository['lockStationTrack']>};
type Control={score:number;population:string;slots:number;expected:number;stronger:{id:string;score:number}[]};
type Wire={id:string;control:Control};

// Every unbounded scan below produces scalar counts or feeds the forward
// portal. Only vote rows, score groups and the stronger (<25) rows can be
// materialized. There is no catalog-sized array/packet or rewindable cursor.
const ready="m.kind='track' AND m.availability='ready' AND NOT(m.id=ANY($2::uuid[]))";
const fresh=`${ready} AND NOT(m.id=ANY($3::uuid[]))`;
const eligible=`${ready} AND (NOT (SELECT value FROM fresh) OR NOT(m.id=ANY($3::uuid[])))`;
const baseArtist=`${eligible} AND m.artist_id=$1 AND NOT(m.id=ANY($4::uuid[]))`;
const baseZero=`${eligible} AND m.artist_id IS DISTINCT FROM $1 AND NOT(m.id=ANY($4::uuid[]))`;
const scoreMatch=`(
 ((SELECT score FROM cutoff)=4 AND ${baseArtist}) OR
 ((SELECT score FROM cutoff)=0 AND ${baseZero}) OR
 (${eligible} AND m.id=ANY(ARRAY(SELECT id FROM boosted WHERE score=(SELECT score FROM cutoff))))
)`;

export const artistExactCohortQuery=`WITH
 fresh AS MATERIALIZED (SELECT EXISTS(SELECT FROM media_items m WHERE ${fresh}) AS value),
 boosted AS MATERIALIZED (
  SELECT m.id,(CASE WHEN m.artist_id=$1 THEN 4::float8 ELSE 0::float8 END+v.weight) AS score
  FROM unnest($4::uuid[],$5::float8[]) v(id,weight) JOIN media_items m ON m.id=v.id
  WHERE ${eligible}
 ),
 counts AS MATERIALIZED (
  SELECT count(*) FILTER(WHERE m.artist_id=$1 AND NOT(m.id=ANY($4::uuid[]))) AS artists,
   count(*) FILTER(WHERE m.artist_id IS DISTINCT FROM $1 AND NOT(m.id=ANY($4::uuid[]))) AS zeros,
   count(*) AS total FROM media_items m WHERE ${eligible}
 ),
 groups AS MATERIALIZED (
  SELECT score,sum(n) AS n FROM (
   SELECT 4::float8 AS score,artists AS n FROM counts UNION ALL
   SELECT 0::float8,zeros FROM counts UNION ALL
   SELECT score,count(*) FROM boosted GROUP BY score
  ) grouped WHERE n>0 GROUP BY score
 ),
 ordered AS MATERIALIZED (
  SELECT score,n,coalesce(sum(n) OVER(ORDER BY score DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS above
  FROM groups
 ),
 cutoff AS MATERIALIZED (
  SELECT score,n,(least(${STATION_SHORTLIST_LIMIT},(SELECT total FROM counts))-above)::int AS slots,
   least(${STATION_SHORTLIST_LIMIT},(SELECT total FROM counts))::int AS expected
  FROM ordered WHERE above<least(${STATION_SHORTLIST_LIMIT},(SELECT total FROM counts))
   AND above+n>=least(${STATION_SHORTLIST_LIMIT},(SELECT total FROM counts))
 ),
 stronger AS MATERIALIZED (
  SELECT id,score FROM (
   SELECT id,score FROM boosted WHERE score>(SELECT score FROM cutoff)
   UNION ALL SELECT m.id,4::float8 FROM media_items m WHERE ${baseArtist} AND 4>(SELECT score FROM cutoff)
  ) higher ORDER BY score DESC,id LIMIT ${STATION_SHORTLIST_LIMIT}
 ),
 control AS MATERIALIZED (
  SELECT jsonb_build_object('score',score,'population',n::text,'slots',slots,'expected',expected,
   'stronger',coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'score',score) ORDER BY score DESC,id) FROM stronger),'[]'::jsonb)) AS value
  FROM cutoff
 )
SELECT m.id,(SELECT value FROM control) AS control FROM media_items m WHERE ${scoreMatch} ORDER BY m.id`;

function controlFrom(row:Wire):Control{
 const c=row.control;
 if(!uuid.test(row.id)||!c||!Number.isFinite(c.score)||c.score<0||c.score>5||
    typeof c.population!=='string'||!/^[1-9][0-9]*$/.test(c.population)||
    !Number.isSafeInteger(Number(c.population))||!Number.isInteger(c.slots)||c.slots<1||c.slots>STATION_SHORTLIST_LIMIT||
    !Number.isInteger(c.expected)||c.expected<c.slots||c.expected>STATION_SHORTLIST_LIMIT||
    Number(c.population)<c.slots||!Array.isArray(c.stronger)||c.stronger.length!==c.expected-c.slots||
    new Set(c.stronger.map(x=>x.id)).size!==c.stronger.length||
    c.stronger.some(x=>!uuid.test(x.id)||!Number.isFinite(x.score)||x.score<=c.score||x.score>5))throw new Unavailable('Invalid exact Artist control');
 return c;
}

/** Exact Artist selection under one portal snapshot, on the profile-locked
 * station transaction. Requires the separately attested fixed temp helper.
 * This function neither installs a helper nor enables normal server startup.
 * Roll back every speculative setting/portal before the ordinary winner lock.
 */
export async function rankAndLockArtistExactCohort(client:PoolClient,input:Input):Promise<Result>{
 const recent=input.recent??new Set<string>();
 if(!uuid.test(input.artistId)||input.feedback.length>feedbackLimit||recent.size>recentLimit||
    !Number.isFinite(input.now.getTime())||[...recent].some(id=>!uuid.test(id)))return {outcome:'unavailable'};
 const votes=new Map(input.feedback.map(v=>[v.mediaItemId,v])),down:string[]=[],up:string[]=[],weights:number[]=[];
 for(const [id,vote] of votes){
  if(!uuid.test(id))return {outcome:'unavailable'};
  if(vote.vote==='down'){down.push(id);continue;}
  const weight=positiveVoteWeight(input.now,vote.updatedAt);
  if(!Number.isFinite(weight))return {outcome:'unavailable'};
  if(weight>0){up.push(id);weights.push(weight);}
 }
 await client.query('SAVEPOINT ezra_artist_exact_scope');
 let drew=false,failure:unknown,selected:string|undefined,empty=false;
 const deadline=performance.now()+workMs;
 const budget=()=>{if(performance.now()>=deadline)throw new Unavailable('Exact Artist work budget exhausted');};
 const draw=()=>{drew=true;const value=input.random();if(!(value>=0&&value<1))throw Error('Invalid Artist draw');return value;};
 try{
  await client.query('SELECT ezra_station_budget.narrow_artist_temp()');
  const settings=(await client.query<{name:string;value:number}>("SELECT name,setting::int AS value FROM pg_settings WHERE name IN ('statement_timeout','temp_file_limit','work_mem')")).rows;
  const limits=new Map(settings.map(s=>[s.name,s.value])),previous=limits.get('statement_timeout'),temp=limits.get('temp_file_limit'),memory=limits.get('work_mem');
  if(previous===undefined||!Number.isSafeInteger(previous)||previous<0||temp===undefined||temp<0||temp>tempKiB||
     memory===undefined||memory<64||memory>workMemKiB)throw new Unavailable('Artist database bounds are not qualified');
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(previous===0?statementMs:Math.min(previous,statementMs))]);
  budget();
  await client.query('DECLARE ezra_artist_exact NO SCROLL CURSOR FOR '+artistExactCohortQuery,[input.artistId,down,[...recent],up,weights]);
  const next=async()=>{budget();const row=(await client.query<Wire>('FETCH NEXT FROM ezra_artist_exact')).rows[0];budget();return row;};
  const first=await next();
  if(!first)empty=true;
  else{
   const control=controlFrom(first),encoded=JSON.stringify(control),population=Number(control.population),indices:number[]=[];
   if(population===control.slots)for(let n=0;n<control.slots;n++)indices.push(n);
   else{
    const swaps=new Map<number,number>();
    for(let n=0;n<control.slots;n++){const chosen=n+Math.floor(draw()*(population-n));indices.push(swaps.get(chosen)??chosen);swaps.set(chosen,swaps.get(n)??n);}
   }
   const track=(id:string):StationTrack=>({id,kind:'track',availability:'ready',artistId:null,metadata:null});
   const ranked:RankedCandidate[]=control.stronger.map(row=>({track:track(row.id),score:row.score}));
   let at=0;
   for(const index of indices.sort((a,b)=>a-b)){
    let row=first;
    if(index>0){
     const skip=index-at-1;budget();
     if(skip>0&&(await client.query(`MOVE FORWARD ${skip} FROM ezra_artist_exact`)).rowCount!==skip)throw Error('Artist cohort ordinal missing');
     const found=await next();if(!found||!uuid.test(found.id)||JSON.stringify(found.control)!==encoded)throw Error('Artist cohort snapshot changed');
     row=found;at=index;
    }
    ranked.push({track:track(row.id),score:control.score});
   }
   if(new Set(ranked.map(x=>x.track.id)).size!==control.expected)throw Error('Artist shortlist changed');
   ranked.sort((a,b)=>b.score-a.score||a.track.id.localeCompare(b.track.id));
   budget();selected=chooseCandidate(ranked,draw).id;
  }
  await client.query('CLOSE ezra_artist_exact');budget();
 }catch(error){failure=error;}
 // Cleanup failure is never an admission refusal and never permits rerolling.
 await client.query('ROLLBACK TO SAVEPOINT ezra_artist_exact_scope');
 await client.query('RELEASE SAVEPOINT ezra_artist_exact_scope');
 if(failure){if(!drew&&(failure instanceof Unavailable||preDrawErrors.has((failure as {code?:string})?.code??'')))return {outcome:'unavailable'};throw failure;}
 if(empty)return {outcome:'no-candidates'};
 if(!selected)throw Error('Artist winner missing');
 const locked=await input.lockWinner(selected);
 return locked?{outcome:'locked',track:locked}:{outcome:'winner-changed'};
}

/** Trusted composition only; callers must first attest the fixed helper for
 * this exact pool. This token never comes from HTTP or an environment flag. */
export function exactArtistCohortOptions(database:Pool,bootstrap?:{database:Pool;capability:'artist-exact-cohort-v1'}){
 if(!bootstrap||bootstrap.database!==database||bootstrap.capability!=='artist-exact-cohort-v1')return undefined;
 let active=0;
 const rank:typeof rankAndLockArtistExactCohort=async(client,input)=>{
  if(active>=2)throw new MusicError(503,'Station capacity is busy. Retry in a moment.');
  active++;
  try{
   const result=await rankAndLockArtistExactCohort(client,input);
   if(result.outcome==='unavailable')throw new MusicError(503,'Bounded station selection is unavailable. Retry in a moment.');
   return result;
  }
  finally{active--;}
 };
 return Object.freeze({rankArtistCursor:rank,rankArtistCursorOnRetry:true as const,rankArtistFeedbackLimit:128 as const});
}
