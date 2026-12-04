import {probeColdMembers} from '../api/auth/session';
import {BrowserDeviceKey} from './device-key';
import {DeviceStore} from './device-store';
import {verifyColdOfflineGrant} from './cold-grant';
import {coldGrantStorage} from './cold-grant-storage';
import {coldGrantLifecycleChannel} from './cold-grant-lifecycle';
import {OfflineTrackPlayer} from './offline-player';
import {recheckColdOfflineBookDevice} from './book-device-session';

const verify=document.querySelector<HTMLButtonElement>('#offline-book-verify')!;
const clear=document.querySelector<HTMLButtonElement>('#offline-book-clear')!;
const audio=document.querySelector<HTMLAudioElement>('#offline-book-audio')!;
const state=document.querySelector<HTMLElement>('#offline-book-state')!;
const chapters=document.querySelector<HTMLOListElement>('#offline-book-chapters')!;
const heading=document.querySelector<HTMLHeadingElement>('#offline-launch-title')!;
const intro=document.querySelector<HTMLElement>('#offline-launch-intro')!;
const launchStatus=document.querySelector<HTMLElement>('#offline-launch-status')!;
const help=document.querySelector<HTMLElement>('#offline-book-help')!;
function showVerified(verified:boolean){
 heading.textContent=verified?'Offline audiobook':'Offline access is locked';
 document.title='Ezra Audio · '+heading.textContent;
 intro.hidden=launchStatus.hidden=help.hidden=verify.hidden=verified;
}
type Stored=NonNullable<Awaited<ReturnType<typeof coldGrantStorage.readSelectedBook>>>;
let epoch=0,store:DeviceStore|null=null,player:OfflineTrackPlayer|null=null,abort:AbortController|null=null;
let blocked=false,disposed=false;
const changes=typeof BroadcastChannel==='function'?new BroadcastChannel(coldGrantLifecycleChannel):null;
const lock=(message='Offline access is locked.')=>{
 ++epoch;abort?.abort();abort=null;
 player?.dispose();player=null;
 if(store)void store.close().catch(()=>{});store=null;
 showVerified(false);audio.hidden=true;chapters.replaceChildren();verify.disabled=blocked||navigator.onLine||disposed;state.textContent=message;
};
const active=(generation:number,operation:AbortController)=>epoch===generation&&!operation.signal.aborted&&!disposed;
const forget=async(snapshot:Stored,current:()=>boolean)=>{
 if(await coldGrantStorage.invalidate(snapshot,current)==='cleared')changes?.postMessage({kind:'cleared'});
};
if(changes)changes.onmessage=event=>{if(event.data?.kind==='cleared')lock();};

async function online(){
 lock('Online again. Checking Members and this offline device.');
 const operation=new AbortController();abort=operation;const generation=epoch;
 const current=()=>active(generation,operation)&&navigator.onLine;
 const timer=setTimeout(()=>operation.abort(),8000);
 try{
  const snapshot=await coldGrantStorage.readSelectedBook();
  if(!snapshot||!current())return;
  const outcome=await probeColdMembers(operation.signal);
  if(!current())return;
  if(outcome.status==='denied'||outcome.status==='unexpected-response'||outcome.status==='verified'&&outcome.session.profileId.toLowerCase()!==snapshot.binding.profileId){
   await forget(snapshot,current);
   if(current())state.textContent='Offline setup was cleared. Reopen Ezra Audio through Members to set it up again.';
   return;
  }
  if(outcome.status!=='verified')return;
  let ok=false;
  try{ok=await recheckColdOfflineBookDevice(snapshot.binding.profileId,snapshot.binding.deviceId,operation.signal);}catch{/* A failed device check cannot renew access. */}
  if(!current())return;
  if(!ok){
   await forget(snapshot,current);
   if(current())state.textContent='Offline setup was cleared. The device could not be verified online.';
  }else state.textContent='Device verified. Use this bookmarked page after going offline.';
 }catch{/* Keep playback locked on errors. */}
 finally{
  clearTimeout(timer);
  if(epoch===generation&&state.textContent==='Online again. Checking Members and this offline device.')
   state.textContent='Offline access is locked. Reopen Ezra Audio through Members if setup is needed.';
 }
}

verify.addEventListener('click',async()=>{
 if(navigator.onLine||blocked||disposed)return;
 lock('Verifying the saved audiobook…');
 const operation=new AbortController();abort=operation;const generation=epoch;verify.disabled=true;
 const current=()=>active(generation,operation)&&!navigator.onLine&&!blocked;
 const timer=setTimeout(()=>operation.abort(),8000);
 let candidate:DeviceStore|null=null;
 try{
  if((await probeColdMembers(operation.signal)).status!=='transport-failure'||!current())return;
  const snapshot=await coldGrantStorage.readSelectedBook();
  if(!snapshot?.bookId||!current())return;
  const {binding,grant,trustedSigner,bookId}=snapshot;
  const checked=await verifyColdOfflineGrant({stored:grant,binding,trustedSigner,loadBoundKey:BrowserDeviceKey.load,
   compareAndAdvance:(identity,expected,now)=>current()?coldGrantStorage.compareAndAdvance(snapshot,identity,expected,now):Promise.resolve(false)});
  if(checked.status!=='verified'||!current())return;
  candidate=await DeviceStore.open({deviceId:binding.deviceId,trustedKey:trustedSigner});
  await candidate.unlock(binding.profileId,grant.leaseToken);
  const book=await candidate.getReady(bookId);
  if(book?.kind!=='book'||!book.parts.length||!current())return;
  const access=candidate.accessSignal(binding.profileId);
  if(access.aborted)return;
  store=candidate;candidate=null;player=new OfflineTrackPlayer(store,audio);
  access.addEventListener('abort',()=>{if(epoch===generation)lock('Offline access expired or was cleared.');},{once:true});
  for(const [index,part] of book.parts.entries()){
   const button=document.createElement('button'),row=document.createElement('li');
   button.type='button';button.textContent='Load chapter '+(index+1);
   button.addEventListener('click',async()=>{
    if(!current()||access.aborted)return;
    audio.hidden=true;
    const opened=await player?.openBookPart(bookId,part.id,binding.profileId);
    if(!current()||access.aborted)return;
    if(opened){audio.hidden=false;state.textContent='Chapter '+(index+1)+' ready. Press Play to listen.';}
    else state.textContent='This chapter could not be verified. Reconnect and download it again.';
   });
   row.append(button);chapters.append(row);
  }
  showVerified(true);
  state.textContent='Saved audiobook verified. Choose a chapter.';
  heading.focus();
 }catch{/* No private UI or audio is shown unless all checks pass. */}
 finally{
  clearTimeout(timer);
  if(candidate)await candidate.close().catch(()=>{});
  if(epoch===generation&&!store)lock('Offline access is locked. The saved audiobook or its authorization could not be verified.');
 }
});
clear.addEventListener('click',async()=>{
 blocked=true;lock('Clearing offline setup on this browser…');clear.disabled=true;
 try{
  const snapshot=await coldGrantStorage.readSelectedBook();
  if(snapshot)await forget(snapshot,()=>!disposed);
  state.textContent='Offline setup cleared in this browser. Downloads were not removed. Use the signed-in app to revoke a device.';
 }catch{state.textContent='Offline access is locked; could not confirm that this browser’s setup was cleared.';}
 finally{clear.disabled=false;}
});
window.addEventListener('online',()=>void online());
window.addEventListener('offline',()=>lock('Offline access is locked. Verify to open the saved audiobook.'));
window.addEventListener('pagehide',()=>lock());
window.addEventListener('pageshow',event=>{if(event.persisted){lock();if(navigator.onLine)void online();}});
document.addEventListener('visibilitychange',()=>{
 if(document.visibilityState==='hidden')lock();
 else if(navigator.onLine)void online();
});
lock(navigator.onLine?'Save and bookmark this screen while connected. Playback here is available only offline.':'Offline access is locked. Verify to open the saved audiobook.');
if(navigator.onLine)void online();
