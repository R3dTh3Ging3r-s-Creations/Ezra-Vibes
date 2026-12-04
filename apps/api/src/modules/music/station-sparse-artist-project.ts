import { sparseArtistProbeOutcomes } from './station-sparse-artist-observation.js';
import type {SparseArtistWindow} from './station-sparse-artist-window.js';

const edges=[5,10,25,50,100,200,400,700,1_000,2_000,null] as const;
const record=(value:unknown): value is Record<string,unknown> => value!==null&&typeof value==='object'&&!Array.isArray(value);
const counter=(n:unknown): n is number => typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<Number.MAX_SAFE_INTEGER;
export function projectHostArtistAggregate(raw:unknown): SparseArtistWindow|undefined{
  if(!record(raw)||raw.state!=='available'||!counter(raw.sampleCount)||raw.sampleCount<10||
    !Array.isArray(raw.elapsedUpperBoundsMs)||raw.elapsedUpperBoundsMs.length!==edges.length||
    !edges.every((limit,i)=>limit===(raw.elapsedUpperBoundsMs as unknown[])[i])||!record(raw.outcomes))return;
  const rows:Array<[string,{count:number;buckets:number[]}]>=[];
  let total=0;
  for(const label of sparseArtistProbeOutcomes){
    const row=raw.outcomes[label];
    if(!record(row)||!counter(row.count)||!Array.isArray(row.buckets)||row.buckets.length!==edges.length||
       !row.buckets.every(counter)||row.buckets.reduce((a,b)=>a+b,0)!==row.count)return;
    rows.push([label,{count:row.count,buckets:[...row.buckets]}]);total+=row.count;
  }
  if(total!==raw.sampleCount)return;
  return {state:'available',sampleCount:total,elapsedUpperBoundsMs:[...edges],outcomes:Object.fromEntries(rows)};
}
