import type {PoolClient} from 'pg';
import {MoodScore8Reader,type MoodScore8Birth} from '../../db/repositories/mood-score8-reader.js';
import {makeMoodScore8Selector} from './mood-score8-selector.js';
import {STATION_SHORTLIST_LIMIT,type RankedCandidate} from './station-ranking.js';
import {withMoodScore8ProbeBudget} from './mood-score8-read-authority.js';
import type {MoodKey} from './moods.js';

type Select={client:PoolClient;owner:string;session:string;seedKey:string;mood:MoodKey;now:Date;random:()=>number};
export interface OptionalMoodScore8Candidate {
 select(input:Select):Promise<RankedCandidate[]|null>;
 hydrate(client:PoolClient,ids:readonly string[]):Promise<ReadonlySet<string>>;
}
const optionalProofErrors=new Set(['42P01','42703','42501']);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Unwired constructor. Only explicitly composed disposable tests call it. */
export function makeOptionalMoodScore8Candidate(generation:string,basis:MoodScore8Birth):OptionalMoodScore8Candidate|null{
 const selector=makeMoodScore8Selector(basis,basis.orderedIds);
 if(!selector)return null;
 return {
  async select({client,owner,session,seedKey,mood,now,random}){
   if(mood!==basis.mood)return null;
   let proof;
   try {
    proof=await withMoodScore8ProbeBudget(client,()=>new MoodScore8Reader(client).read(generation,basis,owner,session,seedKey,now));
   }catch(error){
    if(optionalProofErrors.has((error as {code?:string})?.code??''))return null;
    throw error;
   }
   if(!proof)return null;
   // The only data the weighted chooser consumes is exact score + ID. Keep
   // both from the admitted snapshot, rather than rebuilding from the later
   // availability read and silently changing the probability distribution.
   return selector.select(proof,random)?.map(({id,score})=>({
    score,track:{id,kind:'track',availability:'ready',artistId:null,metadata:null},
   }))??null;
  },
  async hydrate(client,ids){
   if(!ids.length||ids.length>STATION_SHORTLIST_LIMIT||new Set(ids).size!==ids.length||ids.some(id=>!uuid.test(id)))
    throw new RangeError('Invalid Mood shortlist');
   const result=await client.query<{id:string}>(`
    SELECT id FROM media_items WHERE id=ANY($1::uuid[]) AND kind='track' AND availability='ready'
   `,[ids]);
   return new Set(result.rows.map(row=>row.id));
  },
 };
}
