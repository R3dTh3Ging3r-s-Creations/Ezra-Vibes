import {GuardedProgressCoordinator,type GuardedPosition} from './guarded-progress-coordinator';
import {createGuardedAudiobookTransport} from './guarded-audiobook-transport';

type Failure={message:string;local:GuardedPosition};
/** Experimental ordered adapter. Never use without profile-bound server CAS. */
export function createGuardedProgressWriter(owner:string,bookId:string,notify:(failure:Failure)=>void,onIdle:()=>void=()=>{},onDetached:()=>void=()=>{}){
 let coordinator:GuardedProgressCoordinator|null=null,suspended=false,epoch=0,closed=false,running:Promise<void>|null=null,resuming:{epoch:number;promise:Promise<void>}|null=null,next:GuardedPosition|undefined,active:GuardedPosition|undefined,blocked:Failure|null=null;
 const listeners=new Set<(failure:Failure)=>void>();
 const discard=()=>{if(!closed&&!running&&!resuming&&!next&&!blocked&&!listeners.size)onIdle();};
 // An already reported conflict retains its real local position across later checks.
 const fail=(local:GuardedPosition,message='Listening position changed or could not be confirmed. Saving has stopped. Reload the saved position to check it.')=>{if(blocked)return;blocked={message,local:{...(next??local)}};next=undefined;notify(blocked);for(const listener of listeners)listener(blocked);};
 const drain=()=>{
  if(closed||suspended||running||blocked||!coordinator||!next)return;
  const value=next;next=undefined;active=value;const current=coordinator;
  running=(async()=>{const result=await current.save(value);if(closed||current!==coordinator)return;if(result==='conflict')fail(value);else if(result==='superseded'&&suspended&&!next)next=value;})().finally(()=>{running=null;active=undefined;drain();discard();});
 };
 const writer={
  initialize(revision:number){if(!coordinator&&!closed){coordinator=new GuardedProgressCoordinator(owner,revision,createGuardedAudiobookTransport(bookId));if(suspended)epoch=coordinator.suspend();}},
  write(value:GuardedPosition){if(closed)return;if(blocked){blocked={...blocked,local:{...value}};for(const listener of listeners)listener(blocked);return;}next={...value};drain();},
  suspend(){if(closed)return;suspended=true;if(active&&!next)next={...active};if(coordinator)epoch=coordinator.suspend();},
  resume(latest?:GuardedPosition):Promise<void>{
   if(closed||!suspended)return Promise.resolve();if(!coordinator){suspended=false;return Promise.resolve();}
   if(resuming?.epoch===epoch)return resuming.promise;
   const current=coordinator,version=epoch;const promise=(async()=>{const result=await current.confirm(version,owner);if(closed||current!==coordinator||version!==epoch)return;
    if(result==='verified'){suspended=false;if(latest)next={...latest};drain();}
    else if(result==='conflict'||result==='unavailable'){suspended=false;fail(latest??next??active??{chapterId:'',positionMs:0,completed:false});}
   })().finally(()=>{if(resuming?.promise===promise)resuming=null;discard();});resuming={epoch:version,promise};return promise;
  },
  async settle(){while(resuming||running){const pending=resuming?.promise??running;if(pending)await pending;}},
  subscribe(listener:(failure:Failure)=>void){listeners.add(listener);if(blocked)listener(blocked);return()=>{listeners.delete(listener);if(!listeners.size)onDetached();discard();};},
  resumeDetached(){if(!listeners.size&&suspended&&!closed)void writer.resume();},
  abort(){closed=true;next=undefined;coordinator?.close();listeners.clear();},
 };return writer;
}
