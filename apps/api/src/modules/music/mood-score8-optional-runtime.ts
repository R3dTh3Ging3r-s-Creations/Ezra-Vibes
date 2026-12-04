import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import type {Pool,PoolClient} from 'pg';
import {MoodScore8Reader} from '../../db/repositories/mood-score8-reader.js';
import {withMoodScore8ProbeBudget,withMoodScore8ReadAuthority} from './mood-score8-read-authority.js';
import {makeOptionalMoodScore8Candidate,type OptionalMoodScore8Candidate} from './mood-score8-station-candidate.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const retryMs=30_000,pinTimeoutMs=150,artifactStatementBudgetMs=1_000,artifactAcquireBudgetMs=1_000;
export type MoodScore8Dependencies={
 /** Externally supplied qualified, separately authenticated artifact reader.
  * No environment URL or request can construct it. The caller owns the pool
  * and must provide a finite native connection timeout to reclaim stalled waiters. */
 artifactDatabase:Pick<Pool,'connect'>;
 readPin?:(path:string)=>Promise<string|null>;
};
export const moodScore8Configured=(environment:NodeJS.ProcessEnv)=>environment.MEDIA_STATION_MOOD_SCORE8_ENABLED==='true';

async function readPin(path:string):Promise<string|null>{
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=await file.stat();
  if(!stat.isFile()||stat.uid!==0||stat.nlink!==1||(stat.mode&0o022)!==0||stat.size>37)return null;
  const buffer=Buffer.alloc(38),{bytesRead}=await file.read(buffer,0,buffer.length,0);
  return buffer.subarray(0,bytesRead).toString('ascii').replace(/\n$/,'');
 }finally{await file.close();}
}

async function readRestrictedBasis(client:PoolClient,generation:string){
 try{
  await client.query('BEGIN READ ONLY');
  const {rows:[settings]}=await client.query<{ms:number}>("SELECT setting::int AS ms FROM pg_settings WHERE name='statement_timeout'");
  const previous=settings?.ms;
  if(previous===undefined||!Number.isSafeInteger(previous)||previous<0)return null;
  const budget=previous===0?artifactStatementBudgetMs:Math.min(previous,artifactStatementBudgetMs);
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(budget)]);
  const identity=await client.query<{qualified:boolean}>(`SELECT EXISTS(
   SELECT FROM pg_catalog.pg_roles r WHERE r.rolname='ezra_mood_artifact_reader'
    AND r.rolname=current_user AND current_user=session_user AND r.rolcanlogin
    AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
  ) AS qualified`);
  if(identity.rows[0]?.qualified!==true)return null;
  return await new MoodScore8Reader(client).loadBasis(generation,'calm');
 }finally{
  try{await client.query('ROLLBACK');}
  catch(error){client.release(true);throw error;}
  client.release();
 }
}

async function hasSnapshotCapability(client:PoolClient):Promise<boolean>{
 const {rows:[row]}=await client.query<{qualified:boolean}>(String.raw`
  SELECT EXISTS(
   SELECT FROM pg_catalog.pg_roles w CROSS JOIN pg_catalog.pg_roles r
   WHERE w.rolname=current_user AND current_user=session_user
   AND w.rolcanlogin AND NOT (w.rolsuper OR w.rolinherit OR w.rolcreaterole OR w.rolcreatedb OR w.rolreplication OR w.rolbypassrls)
   AND r.rolname='ezra_mood_snapshot_reader' AND NOT (r.rolcanlogin OR r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
   AND NOT EXISTS(SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
   AND pg_has_role(w.oid,r.oid,'MEMBER')
  ) AS qualified`);
 return row?.qualified===true;
}

export function prepareOptionalMoodScore8Runtime(environment:NodeJS.ProcessEnv,deps?:MoodScore8Dependencies):
 {candidate:OptionalMoodScore8Candidate;close:()=>void}|undefined{
 if(!moodScore8Configured(environment)||!deps)return undefined;
 const path=environment.MEDIA_STATION_MOOD_GENERATION_FILE;
 if(!path||!isAbsolute(path))return undefined;
 const pin=deps.readPin??readPin;
 let closed=false,nextLoadAt=0,observed:string|null=null,pendingAcquisition=false;
 let warm:{generation:string;candidate:OptionalMoodScore8Candidate}|undefined;
 let loading:Promise<void>|undefined,pendingPin:Promise<string|null>|undefined;
 let observation=0;
 async function loadBasis(generation:string){
  // The caller can fall back immediately; do not start a second underlying
  // checkout while an expired, non-cancelable driver acquisition is unresolved.
  pendingAcquisition=true;
  const deadline=performance.now()+artifactAcquireBudgetMs;
  let expired=false,timer:ReturnType<typeof setTimeout>|undefined;
  const arrived=Promise.resolve().then(()=>deps!.artifactDatabase.connect()).then(client=>{
   if(expired||closed||observed!==generation||performance.now()>=deadline){
    client.release();
    return null;
   }
   return client;
  }).finally(()=>{pendingAcquisition=false;});
  let client:PoolClient|null;
  try{
   client=await Promise.race([arrived,new Promise<null>(resolve=>{
    timer=setTimeout(()=>{expired=true;resolve(null);},artifactAcquireBudgetMs);
   })]);
  }finally{if(timer)clearTimeout(timer);}
  if(!client)return null;
  if(closed||observed!==generation){client.release();return null;}
  return readRestrictedBasis(client,generation);
 }
 async function observePin(){
  // All callers sharing one read have the same authority to use its result.
  // Only a new observation or close can supersede a prior observation.
  if(!pendingPin){
   observation++;
   pendingPin=Promise.resolve().then(()=>pin(path!)).catch(()=>null).finally(()=>{pendingPin=undefined;});
  }
  const started=observation;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const generation=await Promise.race([pendingPin,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),pinTimeoutMs);})]);
   return {started,generation};
  }finally{if(timer)clearTimeout(timer);}
 }
 const sampled=new WeakMap<object,OptionalMoodScore8Candidate>();
 return {
  close(){closed=true;warm=undefined;observed=null;observation++;},
  candidate:{
   async select(input){
    if(closed||input.mood!=='calm'||!await withMoodScore8ProbeBudget(input.client,()=>hasSnapshotCapability(input.client)))return null;
    const {started,generation}=await observePin();
    if(closed||started!==observation)return null;
    if(!generation||!uuid.test(generation)){warm=undefined;observed=null;return null;}
    if(generation!==observed){observed=generation;warm=undefined;nextLoadAt=0;}
    const reload=()=>{
     if(loading||pendingAcquisition||closed||performance.now()<nextLoadAt)return;
     nextLoadAt=performance.now()+retryMs;
     loading=loadBasis(generation).then(basis=>{
      if(closed||observed!==generation)return;
      const candidate=basis&&makeOptionalMoodScore8Candidate(generation,basis);
      if(candidate)warm={generation,candidate:withMoodScore8ReadAuthority(candidate)};
      else warm=undefined;
     }).catch(()=>{if(observed===generation)warm=undefined;}).finally(()=>{loading=undefined;});
    };
    if(!warm||warm.generation!==generation){reload();return null;}
    const current=warm.candidate;
    const admitted=await current.select(input);
    if(!admitted){reload();return null;}
    // Keep the same capability even if another request changes the cache
    // after selection. The caller still performs its authoritative lock.
    sampled.set(input.client,current);
    return admitted;
   },
   async hydrate(client,ids){
    const candidate=sampled.get(client);sampled.delete(client);
    if(!candidate)throw Error('Mood shortlist was not admitted on this transaction');
    return candidate.hydrate(client,ids);
   },
  },
 };
}
