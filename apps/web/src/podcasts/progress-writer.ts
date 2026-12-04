export interface EpisodeProgress {seconds:number;played:boolean}
/** One writer per episode and mounted member: at most one server write in flight.
 * Patches merge into desired state so a row's played toggle cannot restore an old position.
 */
export function createProgressWriter(initial:EpisodeProgress,send:(state:EpisodeProgress)=>Promise<unknown>,isCurrent:()=>boolean,onDesired:(state:EpisodeProgress)=>void,onError:(error:Error)=>void){
 let desired={...initial},dirty=false,running:Promise<void>|undefined;
 async function drain(){
  while(dirty&&isCurrent()){
   const snapshot={...desired};dirty=false;
   try{await send(snapshot);}catch(error){if(isCurrent())onError(error as Error);}
  }
 }
 return {
  update(patch:Partial<EpisodeProgress>){
   if(!isCurrent())return;
   desired={...desired,...patch};dirty=true;onDesired({...desired});
   if(!running)running=drain().finally(()=>{running=undefined;});
  },
  async idle(){await running;},
 };
}
