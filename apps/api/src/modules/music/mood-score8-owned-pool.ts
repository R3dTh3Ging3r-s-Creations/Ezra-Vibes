import {isAbsolute} from 'node:path';
import pg from 'pg';
import type {PoolClient} from 'pg';
import {moodScore8Configured,prepareOptionalMoodScore8Runtime,type MoodScore8Dependencies} from './mood-score8-optional-runtime.js';

const shutdownWatchdogMs=1_000;
type NativePool={connect():Promise<PoolClient>;end():Promise<void>};
type DrainOutcome=Readonly<{outcome:'drained'|'drain-failed'|'drain-timeout'}>;

/** Dormant process-owned adapter; only an explicit caller supplies a dedicated
 * restricted connection string. No ambient application pool or credentials. */
export function ownMoodScore8ArtifactPool(target:string|NativePool){
 const native=typeof target==='string'?new pg.Pool({connectionString:target,max:1,
  connectionTimeoutMillis:350,statement_timeout:500,query_timeout:800,idleTimeoutMillis:5_000}):undefined;
 // pg removes an idle socket on error. Do not let an optional connection's
 // unhandled 'error' terminate the API or expose connection details.
 native?.on('error',()=>{});
 const pool:NativePool=native??target as NativePool;
 let closing=false;
 let draining:Promise<DrainOutcome>|undefined;

 async function close():Promise<DrainOutcome>{
  closing=true;
  draining??=Promise.resolve().then(()=>pool.end()).then(
   ()=>({outcome:'drained'}),()=>({outcome:'drain-failed'}));
  let watchdog:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([draining,new Promise<DrainOutcome>(resolve=>{
   watchdog=setTimeout(()=>resolve({outcome:'drain-timeout'}),shutdownWatchdogMs);
  })]);}
  finally{if(watchdog)clearTimeout(watchdog);}
 }

 return {artifactDatabase:{async connect(){
  if(closing)throw Error('Mood artifact pool is closing');
  const lease=await pool.connect();
  if(closing){
   lease.release();
   throw Error('Mood artifact pool is closing');
  }
  return lease; // runtime releases this lease in its transaction finally path
 }},close};
}

/** Optional, explicit composition. Not called by normal API startup. */
export function prepareOwnedMoodScore8Runtime(environment:NodeJS.ProcessEnv,configuration:{
 connectionString:string;readPin?:MoodScore8Dependencies['readPin'];
}){
 const path=environment.MEDIA_STATION_MOOD_GENERATION_FILE;
 if(!moodScore8Configured(environment)||!path||!isAbsolute(path))return undefined;
 const owner=ownMoodScore8ArtifactPool(configuration.connectionString);
 const runtime=prepareOptionalMoodScore8Runtime(environment,{artifactDatabase:owner.artifactDatabase,readPin:configuration.readPin})!;
 return {candidate:runtime.candidate,close:()=>{
  // Prevent new runtime work before ending admission on the owned pool.
  runtime.close();
  return owner.close();
 }};
}
