import type {MoodKey} from './moods.js';
import {positiveVoteWeight, STATION_SHORTLIST_LIMIT, type StationFeedback} from './station-ranking.js';

// Pure admission foundation. A future caller must attest coverage and
// freshness in the same snapshot as these complete current inputs.
const BASIS_LIMIT=100_000,TOUCH_LIMIT=128;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
function lower<T>(values:readonly T[],value:T,cmp:(a:T,b:T)=>number){
 let lo=0,hi=values.length;
 while(lo<hi){const mid=(lo+hi)>>>1;if(cmp(values[mid]!,value)<0)lo=mid+1;else hi=mid;}
 return lo;
}
const numberOrder=(a:number,b:number)=>a-b;
const upper=(values:readonly number[],value:number)=>lower(values,value+1,numberOrder);
function selectBase(size:number,removed:readonly number[],rank:number){
 let lo=0,hi=size-1;
 while(lo<hi){const mid=(lo+hi)>>>1;if(mid+1-upper(removed,mid)>rank)hi=mid;else lo=mid+1;}
 return lo;
}
type Identity={policy:string;revision:string;mood:MoodKey};
type Override={id:string;ready:boolean;normalizedGenreCount:number;baseline:MoodKey|null;personal:MoodKey|null;consensus:MoodKey|null};
export type MoodScore8Proof=Identity&{
 coverage:'complete'|'unknown'; precedence:'complete'|'unknown'; feedback:'complete'|'unknown';
 overrides:readonly Override[]; votes:readonly StationFeedback[]; recent:ReadonlySet<string>; now:Date;
};
type RankedId={id:string;score:number};
type Selector={select(proof:MoodScore8Proof,random:()=>number):RankedId[]|null};

export function makeMoodScore8Selector(identity:Identity,orderedIds:readonly string[]):Selector|null{
 if(!identity.policy||!identity.revision||orderedIds.length>BASIS_LIMIT)return null;
 const base=[...orderedIds];
 for(const [i,id] of base.entries())if(!uuid.test(id)||(i>0&&compare(base[i-1]!,id)>=0))return null;
 const {policy,revision,mood}=identity;
 return {select(proof,random){
  if(proof.policy!==policy||proof.revision!==revision||proof.mood!==mood||
     proof.coverage!=='complete'||proof.precedence!=='complete'||proof.feedback!=='complete'||
     proof.overrides.length+proof.votes.length+proof.recent.size>TOUCH_LIMIT||!Number.isFinite(proof.now.getTime()))return null;
  const baseRank=(id:string)=>lower(base,id,compare);
  const removed=new Set<number>(),additions=new Set<string>(),touched=new Set<string>();
  for(const row of proof.overrides){
   if(!uuid.test(row.id)||touched.has(row.id)||!Number.isSafeInteger(row.normalizedGenreCount)||row.normalizedGenreCount<0)return null;
   touched.add(row.id);
   const index=baseRank(row.id),member=base[index]===row.id;
   const qualified=row.ready&&row.normalizedGenreCount>=2;
   if(member!==(qualified&&row.baseline===mood))return null;
   const matches=qualified&&(row.personal??row.consensus??row.baseline)===mood;
   if(member&&!matches)removed.add(index);
   if(!member&&matches)additions.add(row.id);
  }
  const exclude=(id:string)=>{
   const index=baseRank(id);
   if(base[index]===id)removed.add(index);
   additions.delete(id);
  };
  for(const id of proof.recent){if(!uuid.test(id))return null;exclude(id);}
  const strong:RankedId[]=[],voted=new Set<string>();
  for(const vote of proof.votes){
   if(!uuid.test(vote.mediaItemId)||voted.has(vote.mediaItemId)||!Number.isFinite(vote.updatedAt.getTime()))return null;
   voted.add(vote.mediaItemId);
   if(vote.vote==='down'){exclude(vote.mediaItemId);continue;}
   if(vote.vote!=='up')return null;
   const id=vote.mediaItemId,index=baseRank(id);
   if(!(base[index]===id&&!removed.has(index))&&!additions.has(id))continue;
   const score=8+positiveVoteWeight(proof.now,vote.updatedAt);
   if(score>8){strong.push({id,score});exclude(id);}
  }
  const slots=STATION_SHORTLIST_LIMIT-strong.length;
  const count=base.length-removed.size+additions.size;
  // No draw unless the complete score-8 tie strictly overflows the shortlist.
  if(slots<1||count<=slots)return null;
  const exclusions=[...removed].sort(numberOrder),added=[...additions].sort(compare);
  const insertedRanks=added.map((id,index)=>{const rank=baseRank(id);return rank-lower(exclusions,rank,numberOrder)+index;});
  const at=(rank:number)=>{
   const i=lower(insertedRanks,rank,numberOrder);
   return insertedRanks[i]===rank?added[i]!:base[selectBase(base.length,exclusions,rank-i)]!;
  };
  const swaps=new Map<number,number>();
  for(let i=0;i<slots;i++){
   const j=i+Math.floor(random()*(count-i)),rank=swaps.get(j)??j;
   swaps.set(j,swaps.get(i)??i);
   strong.push({id:at(rank),score:8});
  }
  return strong.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
 }};
}
