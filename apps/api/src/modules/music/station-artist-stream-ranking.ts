import type {StationTrack} from '../../db/repositories/media-repository.js';
import {positiveVoteWeight,STATION_SHORTLIST_LIMIT,type RankedCandidate,type StationFeedback} from './station-ranking.js';

const limit=STATION_SHORTLIST_LIMIT;

class TopCounts {
 private readonly counts=new Map<number,number>();
 private floor=Number.NEGATIVE_INFINITY;
 add(score:number){
  const current=this.counts.get(score);
  if(current!==undefined){this.counts.set(score,current+1);return;}
  if(this.counts.size===limit){
   if(score<this.floor)return;
   this.counts.delete(this.floor);
  }
  this.counts.set(score,1);
  this.floor=Math.min(...this.counts.keys());
 }
 cutoff(){
  let slots=limit;
  let cutoff:number|undefined,count=0;
  for(const [score,frequency] of [...this.counts].sort(([a],[b])=>b-a)){
   cutoff=score;count=frequency;
   if(frequency>=slots)return {cutoff,slots,count,expected:limit};
   slots-=frequency;
  }
  return {cutoff,slots:count,count,expected:limit-slots};
 }
}

// Same selected indices and number of draws as the stock partial shuffle,
// including the no-draw case where the complete cutoff group fits.
function cutoffIndices(count:number,slots:number,random:()=>number):ReadonlySet<number>|null{
 if(count<=slots)return null;
 const swaps=new Map<number,number>(),selected=new Set<number>();
 for(let i=0;i<slots;i++){
  const j=i+Math.floor(random()*(count-i));
  selected.add(swaps.get(j)??j);
  swaps.set(j,swaps.get(i)??i);
 }
 return selected;
}

/** Dormant exact Artist fallback. replay must iterate the SAME immutable
 * snapshot in unique canonical UUID order in bounded pages. A weaker source
 * (e.g. two READ COMMITTED statements) cannot preserve the random transcript.
 * Errors on the second pass must abort, never restart ranking with new draws.
 * The bound applies to retained catalog payload and score counts, not I/O or
 * the already supplied owner/seed feedback array. */
export async function rankArtistSnapshot({replay,artistId,feedback,now,recent=new Set<string>(),random=Math.random}:{
 replay:()=>AsyncIterable<readonly StationTrack[]>;artistId:string;feedback:readonly StationFeedback[];
 now:Date;recent?:ReadonlySet<string>;random?:()=>number;
}):Promise<RankedCandidate[]>{
 const votes=new Map(feedback.map(vote=>[vote.mediaItemId,vote]));
 function score(track:StationTrack):number|null{
  if(track.kind!=='track'||track.availability!=='ready')return null;
  const vote=votes.get(track.id);
  if(vote?.vote==='down')return null;
  const points=(track.artistId===artistId?4:0)+(vote?.vote==='up'?positiveVoteWeight(now,vote.updatedAt):0);
  if(!Number.isFinite(points))throw Error('Invalid Artist station score in snapshot');
  return points;
 }
 async function scan(accept:(track:StationTrack,score:number)=>void){
  let previous:string|undefined;
  for await(const page of replay())for(const track of page){
   if(previous!==undefined&&track.id<=previous)throw Error('Artist snapshot must be uniquely UUID ordered');
   previous=track.id;
   const value=score(track);
   if(value!==null)accept(track,value);
  }
 }
 const fresh=new TopCounts(),old=new TopCounts();
 let anyFresh=false;
 await scan((track,value)=>{
  if(recent.has(track.id))old.add(value);
  else{anyFresh=true;fresh.add(value);}
 });
 const {cutoff,slots,count,expected}=(anyFresh?fresh:old).cutoff();
 if(cutoff===undefined)return [];
 const indices=cutoffIndices(count,slots,random);
 let seen=0;
 const chosen:RankedCandidate[]=[];
 await scan((track,value)=>{
  if(recent.has(track.id)===anyFresh||value<cutoff)return;
  if(value===cutoff){
   const ordinal=seen++;
   if(seen>count)throw Error('Artist snapshot changed during replay');
   if(indices&&!indices.has(ordinal))return;
  }
  if(chosen.length===limit)throw Error('Artist snapshot changed during replay');
  chosen.push({track,score:value});
 });
 if(seen!==count||chosen.length!==expected)throw Error('Artist snapshot changed during replay');
 return chosen.sort((a,b)=>b.score-a.score||(a.track.id<b.track.id?-1:a.track.id>b.track.id?1:0));
}
