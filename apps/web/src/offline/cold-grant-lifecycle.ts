import {coldGrantStorage} from './cold-grant-storage';

/** Candidate only. No Docker/release toggle, enrollment, or player uses this. */
export const coldOfflineLifecycleEnabled=import.meta.env.VITE_COLD_OFFLINE_LIFECYCLE==='true';
export const coldGrantLifecycleChannel='ezra-audio-cold-grant-v1';

function announceCleared():void{
 // Other tabs must reread the enrollment; this signal is not authorization.
 try{
  const channel=new BroadcastChannel(coldGrantLifecycleChannel);
  try{channel.postMessage({kind:'cleared'});}finally{channel.close();}
 }catch{/* The durable deletion remains authoritative. */}
}

export async function applyColdMemberDecision(decision:{status:'denied'}|{status:'verified';profileId:string},stillCurrent:()=>boolean):Promise<boolean>{
 const normalized=decision.status==='verified'?{status:'verified' as const,profileId:decision.profileId.toLowerCase()}:decision;
 const cleared=await coldGrantStorage.invalidateForMemberDecision(normalized,stillCurrent);
 if(cleared)announceCleared();
 return cleared;
}

export async function clearColdDeviceGrant(profileId:string,deviceId:string):Promise<boolean>{
 const cleared=await coldGrantStorage.invalidateForDevice(profileId.toLowerCase(),deviceId.toLowerCase());
 if(cleared)announceCleared();
 return cleared;
}
