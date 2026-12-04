import type {PoolClient} from 'pg';
import type {MediaRepository,StationTrack} from '../../db/repositories/media-repository.js';
import {chooseCandidate,positiveVoteWeight,STATION_SHORTLIST_LIMIT,type RankedCandidate,type StationFeedback} from './station-ranking.js';

const shortlist=STATION_SHORTLIST_LIMIT;
const maxFeedback=128,maxRecent=10,maxCohort=100_000,maxTempKiB=256,maxWorkMemKiB=4_096;
const statementMs=100,workMs=1_500;
const reversible=new Set(['57014','55P03','53400']);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
class CensusUnavailable extends Error {}
type Locked=NonNullable<Awaited<ReturnType<MediaRepository['lockStationTrack']>>>;
type Result={outcome:'unavailable'|'winner-changed'}|{outcome:'locked';track:Locked};
type CensusRow={id:string;candidates:number|null;stronger:string[]|null};
const relevant="m.kind='track' AND m.availability='ready' AND m.artist_id=$1 AND NOT(m.id=ANY($2::uuid[]))";
const cutoff=`${relevant} AND NOT(m.id=ANY($3::uuid[]))`;
const census=`SELECT m.id,
 CASE WHEN row_number() OVER (ORDER BY m.id)=1 THEN (SELECT count(*)::int FROM
  (SELECT 1 FROM media_items m WHERE ${cutoff} LIMIT ${maxCohort+1}) counted) END AS candidates,
 CASE WHEN row_number() OVER (ORDER BY m.id)=1 THEN ARRAY(
  SELECT m.id FROM media_items m WHERE ${relevant} AND m.id=ANY($3::uuid[]) ORDER BY m.id LIMIT ${shortlist}) END AS stronger
 FROM media_items m WHERE ${cutoff} ORDER BY m.id`;

/** Dormant exact score-4 Artist admission. This function does not change the
 * privileged temp limit; it requires a sufficiently bounded caller session.
 * Call inside the existing station transaction with its ordinary winner lock. */
type CensusInput={
 artistId:string;now:Date;feedback:readonly StationFeedback[];recent:ReadonlySet<string>;random:()=>number;
};
type CensusSelection={outcome:'selected';id:string};
type CensusUnavailableResult={outcome:'unavailable'};

export function rankAndLockForwardArtistCensus(client:PoolClient,input:CensusInput&{
 lockWinner:(id:string)=>ReturnType<MediaRepository['lockStationTrack']>;
}):Promise<Result>{
 return withForwardArtistSelection(client,input,async id=>{
  const track=await input.lockWinner(id);
  return track?{outcome:'locked',track} as const:{outcome:'winner-changed'} as const;
 });
}

export function selectForwardArtistCensus(client:PoolClient,input:CensusInput):Promise<CensusSelection|CensusUnavailableResult>{
 return withForwardArtistSelection(client,input,async id=>({outcome:'selected',id}));
}

async function withForwardArtistSelection<T>(
 client:PoolClient,input:CensusInput,accept:(id:string)=>Promise<T>,
):Promise<CensusUnavailableResult|T>{
 if(input.feedback.length>maxFeedback||input.recent.size>maxRecent||
    !uuid.test(input.artistId)||!Number.isFinite(input.now.getTime()))return {outcome:'unavailable'};
 const excluded=new Set(input.recent);
 const votes=new Map(input.feedback.map(vote=>[vote.mediaItemId,vote]));
 const scores=new Map<string,number>();
 for(const [id,vote] of votes){
  if(!uuid.test(id))return {outcome:'unavailable'};
  if(vote.vote==='down'){excluded.add(id);continue;}
  const score=4+positiveVoteWeight(input.now,vote.updatedAt);
  if(!Number.isFinite(score))return {outcome:'unavailable'};
  if(score>4)scores.set(id,score);
 }
 if([...excluded].some(id=>!uuid.test(id)))return {outcome:'unavailable'};

 await client.query('SAVEPOINT ezra_artist_forward_scope');
 const deadline=performance.now()+workMs;
 let drew=false;
 const verifyBudget=()=>{if(performance.now()>=deadline)throw new CensusUnavailable('Artist forward census budget exhausted');};
 const draw=()=>{
  drew=true;
  const value=input.random();
  if(!(value>=0&&value<1))throw Error('Invalid Artist draw');
  return value;
 };
 let result:T;
 try{
  const settings=await client.query<{name:string;value:number}>(`SELECT name,setting::int AS value FROM pg_settings
   WHERE name IN ('statement_timeout','temp_file_limit','work_mem')`);
  const limits=new Map(settings.rows.map(row=>[row.name,row.value]));
  const previous=limits.get('statement_timeout'),temp=limits.get('temp_file_limit'),workMem=limits.get('work_mem');
  if(previous===undefined||!Number.isSafeInteger(previous)||previous<0||
     temp===undefined||!Number.isSafeInteger(temp)||temp<0||temp>maxTempKiB||
     workMem===undefined||!Number.isSafeInteger(workMem)||workMem<64||workMem>maxWorkMemKiB)
    throw new CensusUnavailable('Artist forward database bounds not qualified');
  const local=previous===0?statementMs:Math.min(previous,statementMs);
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(local)]);
  verifyBudget();
  await client.query('DECLARE ezra_artist_forward NO SCROLL CURSOR FOR '+census,[input.artistId,[...excluded],[...scores.keys()]]);
  const next=async()=>{
   verifyBudget();
   const {rows:[row]}=await client.query<CensusRow>('FETCH NEXT FROM ezra_artist_forward');
   verifyBudget();
   return row;
  };
  const first=await next();
  const count=first?.candidates,stronger=first?.stronger;
  if(!first||!uuid.test(first.id)||count==null||!Number.isSafeInteger(count)||count<shortlist||count>maxCohort||
     !Array.isArray(stronger)||stronger.length>=shortlist||new Set(stronger).size!==stronger.length||
     stronger.some(id=>!scores.has(id)||excluded.has(id)))
   throw new CensusUnavailable('Artist forward cohort not qualified');

  const slots=shortlist-stronger.length;
  const swaps=new Map<number,number>(),ordinals:number[]=[];
  // If the entire cutoff cohort exactly fills the shortlist, stock does
  // not shuffle it. The selected-winner draw still happens afterwards.
  if(count===slots){for(let i=0;i<slots;i++)ordinals.push(i);}
  else for(let i=0;i<slots;i++){
   const j=i+Math.floor(draw()*(count-i));
   ordinals.push(swaps.get(j)??j);swaps.set(j,swaps.get(i)??i);
  }
  const track=(id:string):StationTrack=>({id,kind:'track',availability:'ready',artistId:input.artistId,metadata:null});
  const ranked:RankedCandidate[]=stronger.map(id=>({track:track(id),score:scores.get(id)!}));
  let at=0;
  for(const ordinal of ordinals.sort((a,b)=>a-b)){
   let row=first;
   if(ordinal>0){
    const skip=ordinal-at-1;
    if(skip>0){
     verifyBudget();
     const moved=await client.query(`MOVE FORWARD ${skip} FROM ezra_artist_forward`);
     if(moved.rowCount!==skip)throw Error('Artist forward cursor ordinal missing');
    }
    const current=await next();
    if(!current||current.candidates!==null||current.stronger!==null||!uuid.test(current.id))
     throw Error('Artist forward cursor row missing');
    row=current;at=ordinal;
   }
   ranked.push({track:track(row.id),score:4});
  }
  if(new Set(ranked.map(item=>item.track.id)).size!==shortlist)throw Error('Invalid Artist forward shortlist');
  await client.query('CLOSE ezra_artist_forward');
  verifyBudget();
  ranked.sort((a,b)=>b.score-a.score||a.track.id.localeCompare(b.track.id));
  result=await accept(chooseCandidate(ranked,draw).id);
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(previous)]);
 }catch(error){
  await client.query('ROLLBACK TO SAVEPOINT ezra_artist_forward_scope');
  await client.query('RELEASE SAVEPOINT ezra_artist_forward_scope');
  if(!drew&&(error instanceof CensusUnavailable||reversible.has((error as {code?:string})?.code??'')))
   return {outcome:'unavailable'};
  throw error;
 }
 await client.query('RELEASE SAVEPOINT ezra_artist_forward_scope');
 return result;
}
