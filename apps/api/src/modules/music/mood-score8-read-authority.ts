import type {PoolClient} from 'pg';
import type {OptionalMoodScore8Candidate} from './mood-score8-station-candidate.js';

const readRole='ezra_mood_snapshot_reader';
const preDrawDenied=new Set(['22023','42501','42704']);

const preDrawBudgetMs=100;
const reversibleTimeouts=new Set(['57014','55P03']);

/** Only wrap reads before the first random draw. The stock path can run only
 * after the savepoint and the caller's existing timeout are restored. */
export async function withMoodScore8ProbeBudget<T>(client:PoolClient,read:()=>Promise<T>):Promise<T|null>{
 await client.query('SAVEPOINT mood_score8_budget');
 let value:T|null;
 try{
  const {rows:[settings]}=await client.query<{ms:number}>("SELECT setting::int AS ms FROM pg_settings WHERE name='statement_timeout'");
  const previous=settings?.ms;
  if(previous===undefined||!Number.isSafeInteger(previous)||previous<0)throw Error('Cannot qualify Mood probe budget');
  const local=previous===0?preDrawBudgetMs:Math.min(previous,preDrawBudgetMs);
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(local)]);
  value=await read();
  await client.query("SELECT set_config('statement_timeout',$1,true)",[String(previous)]);
 }catch(error){
  await client.query('ROLLBACK TO SAVEPOINT mood_score8_budget');
  await client.query('RELEASE SAVEPOINT mood_score8_budget');
  if(reversibleTimeouts.has((error as {code?:string})?.code??''))return null;
  throw error;
 }
 await client.query('RELEASE SAVEPOINT mood_score8_budget');
 return value;
}

/** Inactive role bridge. Keep the current snapshot on the transaction that owns
 * the station's profile lock and uncommitted session. No role names or grants
 * can be supplied by request/config here. */
export function withMoodScore8ReadAuthority(candidate:OptionalMoodScore8Candidate):OptionalMoodScore8Candidate {
 async function readUnderRole<T>(client:PoolClient,operation:()=>Promise<T>):Promise<{value:T}|null>{
  const {rows:[identity]}=await client.query<{role:string;principal:string}>(
   'SELECT current_user AS role,session_user AS principal');
  if(!identity||identity.role!==identity.principal)return null;
  await client.query('SAVEPOINT mood_authority');
  try {
   try{await client.query('SET LOCAL ROLE '+readRole);}
   catch(error){
    if(!preDrawDenied.has((error as {code?:string})?.code??''))throw error;
    await client.query('ROLLBACK TO SAVEPOINT mood_authority');
    await client.query('RELEASE SAVEPOINT mood_authority');
    return null;
   }
   const value=await operation();
   await client.query('SET LOCAL ROLE NONE');
   await client.query('RELEASE SAVEPOINT mood_authority');
   return {value};
  } catch(error) {
   // Reverting to the savepoint restores the prior role even when the
   // read statement failed. A sampled failure never consumes another draw.
   await client.query('ROLLBACK TO SAVEPOINT mood_authority');
   await client.query('RELEASE SAVEPOINT mood_authority');
   throw error;
  }
 }
 return {
  async select(input){return (await readUnderRole(input.client,()=>candidate.select(input)))?.value??null;},
  async hydrate(client,ids){
   const result=await readUnderRole(client,()=>candidate.hydrate(client,ids));
   if(!result)throw Error('Mood hydration authority changed after selection');
   return result.value;
  },
 };
}
