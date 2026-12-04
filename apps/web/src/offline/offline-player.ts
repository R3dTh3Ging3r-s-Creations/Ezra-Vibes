import type {DeviceStore} from './device-store';

/** Standalone prototype: no application route or player is wired to it. The
 * caller owns the audio element and must close this session on navigation. */
export class OfflineTrackPlayer {
 private generation=0;private url:string|null=null;private expiresAt=0;private timer:ReturnType<typeof setTimeout>|null=null;private access:AbortSignal|null=null;private abortListener:(()=>void)|null=null;private disposed=false;
 private readonly timeCheck=()=>{if(this.url&&Date.now()>=this.expiresAt)void this.store.lock().catch(()=>{});};
 private readonly reconnect=()=>{void this.store.lock().catch(()=>{});};
 constructor(private readonly store:DeviceStore,private readonly audio:HTMLAudioElement){audio.addEventListener('timeupdate',this.timeCheck);audio.addEventListener('play',this.timeCheck);document.addEventListener('visibilitychange',this.timeCheck);window.addEventListener('focus',this.timeCheck);window.addEventListener('pageshow',this.timeCheck);window.addEventListener('online',this.reconnect);}
 async open(selectionId:string,profileId:string):Promise<boolean>{
  return this.openVerified(selectionId,selectionId,profileId,'track');
 }
 /** The caller explicitly selects a part from a saved book. DeviceStore
  * revalidates the complete signed selection, not just the requested part. */
 async openBookPart(selectionId:string,partId:string,profileId:string):Promise<boolean>{
  return this.openVerified(selectionId,partId,profileId,'book');
 }
 private async openVerified(selectionId:string,partId:string,profileId:string,kind:'track'|'book'):Promise<boolean>{
  if(this.disposed)throw Error('Offline player unavailable');this.close();const generation=this.generation;let access:AbortSignal;
  try{access=this.store.accessSignal(profileId);}catch{return false;}
  this.access=access;this.abortListener=()=>{if(this.generation===generation)this.close();};access.addEventListener('abort',this.abortListener,{once:true});
  try{
   const verified=await this.store.readPartForPlayback(selectionId,partId,profileId);
   if(this.generation!==generation||access.aborted||!verified||verified.kind!==kind||verified.selectionId!==selectionId.toLowerCase()||verified.partId!==partId.toLowerCase()||Date.now()>=verified.expiresAt){if(this.generation===generation)this.close();return false;}
   this.expiresAt=verified.expiresAt;this.url=URL.createObjectURL(verified.blob);this.audio.src=this.url;this.schedule();return true;
  }catch{if(this.generation===generation)this.close();return false;}
 }
 private schedule():void{
  if(!this.url)return;const remaining=this.expiresAt-Date.now();if(remaining<=0){this.timeCheck();return;}
  this.timer=setTimeout(()=>{this.timer=null;this.timeCheck();this.schedule();},Math.min(remaining,1000));
 }
 close():void{
  ++this.generation;if(this.timer!==null)clearTimeout(this.timer);this.timer=null;
  if(this.access&&this.abortListener)this.access.removeEventListener('abort',this.abortListener);this.access=null;this.abortListener=null;
  const url=this.url;this.url=null;this.expiresAt=0;if(url){if(this.audio.getAttribute('src')===url){this.audio.pause();this.audio.removeAttribute('src');this.audio.load();}URL.revokeObjectURL(url);}
 }
 dispose():void{if(this.disposed)return;this.close();this.disposed=true;this.audio.removeEventListener('timeupdate',this.timeCheck);this.audio.removeEventListener('play',this.timeCheck);document.removeEventListener('visibilitychange',this.timeCheck);window.removeEventListener('focus',this.timeCheck);window.removeEventListener('pageshow',this.timeCheck);window.removeEventListener('online',this.reconnect);}
}
