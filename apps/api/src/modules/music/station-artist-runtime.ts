import type {Pool} from 'pg';
import {rankAndLockScopedForwardArtist} from './station-artist-scoped-forward.js';

/** An internal bootstrap dependency, never parsed from request data or environment.
 * Only a deployment bootstrap that has attested the helper for this pool may supply it. */
export type QualifiedArtistForwardBootstrap={
 readonly database:Pool;
 readonly capability:'artist-forward-budget-v1';
};

export function qualifyRuntimeArtistForward(database:Pool,bootstrap?:QualifiedArtistForwardBootstrap){
 if(!bootstrap||bootstrap.database!==database||bootstrap.capability!=='artist-forward-budget-v1')return undefined;
 let active=0;
 const rank:typeof rankAndLockScopedForwardArtist=async(client,input)=>{
  if(active>=2)return {outcome:'unavailable'};
  active++;
  try{return await rankAndLockScopedForwardArtist(client,input);}
  finally{active--;}
 };
 return rank;
}
