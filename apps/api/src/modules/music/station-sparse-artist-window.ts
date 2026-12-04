import {createSparseArtistObservation,sparseArtistProbeOutcomes} from './station-sparse-artist-observation.js';

export type SparseArtistSnapshot = ReturnType<ReturnType<typeof createSparseArtistObservation>['snapshot']>;
const bounds=createSparseArtistObservation().snapshot().elapsedUpperBoundsMs;
const windowMs=300_000,slackMs=5_000,minSamples=10;
const safe=(n:number)=>Number.isSafeInteger(n)&&n>=0&&n<Number.MAX_SAFE_INTEGER;

function take(raw:SparseArtistSnapshot){
  if(raw.elapsedUpperBoundsMs.length!==bounds.length || bounds.some((edge,i)=>edge!==raw.elapsedUpperBoundsMs[i]))return undefined;
  const rows=Object.fromEntries(sparseArtistProbeOutcomes.map(key=>{
    const row=raw.outcomes[key];
    if(!row||!safe(row.count)||row.buckets.length!==bounds.length||!row.buckets.every(safe)||row.buckets.reduce((a,b)=>a+b,0)!==row.count)throw Error('Invalid aggregate');
    return [key,Object.freeze({count:row.count,buckets:Object.freeze([...row.buckets])})];
  }));
  return Object.freeze(rows);
}
type Rows=NonNullable<ReturnType<typeof take>>;
export type SparseArtistWindow={state:'available';sampleCount:number;elapsedUpperBoundsMs:readonly (number|null)[];outcomes:Rows}|{state:'unavailable'};

/** A trusted periodic sampler owns tick, never a request. */
export function createPrivateSparseArtistWindow(clock=()=>performance.now()){
  let previous:{epoch:symbol;time:number;rows:Rows}|undefined;
  let published:{time:number;value:SparseArtistWindow}|undefined;
  function tick(epoch:symbol|undefined,snapshot:SparseArtistSnapshot|undefined){
    const now=clock();
    let rows:Rows|undefined;
    try{rows=snapshot&&take(snapshot);}catch{/* Fail closed without returning producer details. */}
    if(!epoch||!rows||!Number.isFinite(now)){
      previous=undefined;published=undefined;return;
    }
    const current={epoch,time:now,rows};
    const delta=previous&&now-previous.time;
    if(!previous||previous.epoch!==epoch||delta===undefined||delta<0||delta>windowMs+slackMs){
      previous=current;published=undefined;return;
    }
    if(delta<windowMs)return;
    const old=previous;
    previous=current;published=undefined;
    const differences=sparseArtistProbeOutcomes.map(key=>{
      const count=rows[key]!.count-old.rows[key]!.count;
      const buckets=rows[key]!.buckets.map((n,i)=>n-old.rows[key]!.buckets[i]!);
      return [key,Object.freeze({count,buckets:Object.freeze(buckets)})] as const;
    });
    if(differences.some(([,row])=>!safe(row.count)||!row.buckets.every(safe)||row.buckets.reduce((a,b)=>a+b,0)!==row.count))return;
    const sampleCount=differences.reduce((total,[,row])=>total+row.count,0);
    if(!safe(sampleCount)||sampleCount<minSamples)return;
    published={time:now,value:Object.freeze({state:'available',sampleCount,elapsedUpperBoundsMs:Object.freeze([...bounds]),
      outcomes:Object.freeze(Object.fromEntries(differences))})};
  }
  function read():SparseArtistWindow{
    const age=published&&clock()-published.time;
    return published&&age!==undefined&&Number.isFinite(age)&&age>=0&&age<windowMs+slackMs?published.value:{state:'unavailable'};
  }
  return {tick,read};
}
