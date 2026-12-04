import type {PoolClient} from 'pg';
import type {MediaRepository,StationTrack} from '../../db/repositories/media-repository.js';
import {rankArtistSnapshot} from './station-artist-stream-ranking.js';
import {chooseCandidate,type StationFeedback} from './station-ranking.js';

const statementMs=100,workMs=1_500,rowBudget=100_000;
const knownUnavailable=new Set(['57014','55P03']);
class ArtistCursorBudget extends Error {}
type LockedTrack=NonNullable<Awaited<ReturnType<MediaRepository['lockStationTrack']>>>;
type Result={outcome:'unavailable'|'no-candidates'|'winner-changed'}|{outcome:'locked';track:LockedTrack};

/** Dormant owner of one cursor inside the caller's station transaction. The
 * cursor pins the same PostgreSQL snapshot for both passes. Rollback can
 * permit stock fallback only before any draw; post-draw DB errors abort. */
export async function rankAndLockArtistSnapshot(client:PoolClient,input:{
 artistId:string;now:Date;feedback:readonly StationFeedback[];recent?:ReadonlySet<string>;random:()=>number;
 lockWinner:(id:string)=>ReturnType<MediaRepository['lockStationTrack']>;
}):Promise<Result>{
 await client.query('SAVEPOINT ezra_artist_rank_scope');
 let drew=false,passes=0;
 const deadline=performance.now()+workMs;
 const budget=()=>{if(performance.now()>=deadline)throw new ArtistCursorBudget('Artist cursor work budget exhausted');};
 const draw=()=>{drew=true;return input.random();};
 let result:Result;
 try{
  const {rows:[setting]}=await client.query<{ms:number}>("SELECT setting::int AS ms FROM pg_settings WHERE name='statement_timeout'");
  const previous=setting?.ms;
  if(previous===undefined||!Number.isSafeInteger(previous)||previous<0)throw new ArtistCursorBudget('Cannot qualify Artist cursor timeout');
  const local=previous===0?statementMs:Math.min(previous,statementMs);
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(local)]);
  budget();
  await client.query(`DECLARE ezra_artist_rank SCROLL CURSOR FOR
   SELECT m.id,m.kind,NULL AS metadata,m.availability,m.artist_id AS "artistId"
   FROM media_items m WHERE m.kind='track' AND m.availability='ready' ORDER BY m.id`);
  const replay=async function*(){
   budget();
   if(++passes===2)await client.query('MOVE ABSOLUTE 0 FROM ezra_artist_rank');
   let rowsRead=0;
   while(true){
    budget();
    const {rows}=await client.query<StationTrack>('FETCH FORWARD 64 FROM ezra_artist_rank');
    budget();
    rowsRead+=rows.length;
    if(rowsRead>rowBudget)throw new ArtistCursorBudget('Artist cursor row budget exhausted');
    if(!rows.length)break;
    yield rows;
   }
  };
  const ranked=await rankArtistSnapshot({...input,replay,random:draw});
  await client.query('CLOSE ezra_artist_rank');
  budget();
  if(ranked.length){
   const winner=chooseCandidate(ranked,draw);
   // Unlike the cursor, this must observe current availability under the
   // caller's ordinary selected-row lock, never retrying with only a subset.
   const track=await input.lockWinner(winner.id);
   result=track?{outcome:'locked',track}:{outcome:'winner-changed'};
  }else result={outcome:'no-candidates'};
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(previous)]);
 }catch(error){
  await client.query('ROLLBACK TO SAVEPOINT ezra_artist_rank_scope');
  await client.query('RELEASE SAVEPOINT ezra_artist_rank_scope');
  if(!drew&&(error instanceof ArtistCursorBudget||knownUnavailable.has((error as {code?:string})?.code??'')))return {outcome:'unavailable'};
  throw error;
 }
 await client.query('RELEASE SAVEPOINT ezra_artist_rank_scope');
 return result;
}
