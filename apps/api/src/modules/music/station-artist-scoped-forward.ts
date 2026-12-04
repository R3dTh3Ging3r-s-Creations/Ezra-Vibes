import { selectForwardArtistCensus } from './station-artist-forward-census.js';
import type { rankAndLockArtistSnapshot } from './station-artist-pg-cursor.js';

type TrustedArtistRanker=typeof rankAndLockArtistSnapshot;
const missingCapability=new Set(['42883','42501','3F000']);

/** Explicit trusted injection only. This module neither installs nor enables the database helper. */
export const rankAndLockScopedForwardArtist:TrustedArtistRanker=async (client,input)=>{
 const scope='ezra_artist_readonly_budget';
 await client.query('SAVEPOINT '+scope);
 let selection:Awaited<ReturnType<typeof selectForwardArtistCensus>>;
 try{
  let available=true;
  try{
   await client.query('SELECT ezra_station_budget.narrow_artist_temp()');
  }catch(error){
   if(!missingCapability.has((error as {code?:string})?.code??''))throw error;
   available=false;
  }
  selection=available?await selectForwardArtistCensus(client,{...input,recent:input.recent??new Set()}):{outcome:'unavailable'};
 }finally{
  // No unlock window on the profile: it belongs to the outer transaction.
  // Failure here must reject rather than recover into a potentially capped stock path.
  await client.query('ROLLBACK TO SAVEPOINT '+scope);
  await client.query('RELEASE SAVEPOINT '+scope);
 }
 if(selection.outcome==='unavailable')return selection;
 const track=await input.lockWinner(selection.id);
 return track?{outcome:'locked',track}:{outcome:'winner-changed'};
};
