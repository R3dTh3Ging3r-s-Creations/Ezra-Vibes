import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {offlineBookAvailability,offlineBookSigner,OfflineSetupError,openOfflineBookSession,rememberedOfflineBookDevice,stageColdOfflineBookGrant,waitForOfflineBookPreparation,type OfflineBookTransferGroup} from './book-device-session';
import {coldGrantStorage} from './cold-grant-storage';
import {downloadOfflineBook,downloadOfflineBookGroups,requestOfflineBookManifest} from './range-download';

export const offlineBookPilot=import.meta.env.VITE_OFFLINE_BOOK_PILOT==='true';
export const downloadShelf='/audiobooks/downloads';
export const setupMessages={
 browser:'This browser could not open secure downloads. Use the Members HTTPS address in a regular Safari tab.',
 denied:'Offline audiobooks are not enabled for this Members session.',
 session:'Your Members sign-in changed. Sign in again, then reopen this audiobook.',
 service:'Could not reach the offline setup service. Check your connection and try again.',
 response:'The offline setup response could not be verified. No download started.',
 clock:'This device’s clock is behind the server. Set Date & Time automatically, then retry.',
 lease:'This device’s offline access could not be verified. Reconnect through Members and retry.',
 'device-storage':'This browser could not open its secure offline storage. Use a regular Safari tab and check available device storage.',
 manifest:'The audiobook could not be prepared for download. Reconnect and retry.',
};

function offlineWorkerIdentity(){
 return {script:new URL('/offline-launch/worker.js',location.origin).href,scope:new URL('/offline-launch/',location.origin).href};
}
function isOfflineWorkerActive(registration:ServiceWorkerRegistration|undefined,script:string,scope:string){
 return registration?.scope===scope&&registration.active?.scriptURL===script&&registration.active.state==='activated';
}
export async function offlinePageReady(){
 const {script,scope}=offlineWorkerIdentity();
 const registration=await navigator.serviceWorker?.getRegistration(scope);
 return isOfflineWorkerActive(registration,script,scope);
}
export async function installOfflinePage(signal:AbortSignal,refresh=false){
 const {script,scope}=offlineWorkerIdentity();
 if(!navigator.serviceWorker)throw Error('Offline screen unavailable');
 signal.throwIfAborted();
 const timeout=new AbortController();
 const deadline=setTimeout(()=>timeout.abort(new Error('Offline screen unavailable')),12000);
 const setupSignal=AbortSignal.any([signal,timeout.signal]);
 let onAbort:()=>void=()=>{};
 try{
  // Browser registration and updates cannot themselves be cancelled. Bound
  // their wait as well as activation, and ignore any late completion.
  await Promise.race([
   new Promise<never>((_,reject)=>{
    onAbort=()=>reject(setupSignal.reason);
    if(setupSignal.aborted)onAbort();
    else setupSignal.addEventListener('abort',onAbort,{once:true});
   }),
   (async()=>{
    const registration=await navigator.serviceWorker.register(script,{scope,updateViaCache:'none'});
    setupSignal.throwIfAborted();
    if(registration.scope!==scope)throw Error('Offline screen unavailable');
    if(refresh&&isOfflineWorkerActive(registration,script,scope)){
     await registration.update();
     setupSignal.throwIfAborted();
    }
    while(!isOfflineWorkerActive(registration,script,scope)||(refresh&&(registration.installing||registration.waiting))){
     await new Promise(resolve=>setTimeout(resolve,100));
     setupSignal.throwIfAborted();
    }
   })(),
  ]);
 }finally{
  clearTimeout(deadline);
  setupSignal.removeEventListener('abort',onAbort);
 }
}

type Phase='checking'|'ready'|'consent'|'preparing'|'downloading'|'setup'|'saved'|'error'|'storage-full'|'unsupported';
type Session=Awaited<ReturnType<typeof openOfflineBookSession>>;
export function BookDownloadAction({bookId,profile}:{bookId:string;profile:string}){
 const [phase,setPhase]=useState<Phase>('checking'),[message,setMessage]=useState(''),[progress,setProgress]=useState(0),[sections,setSections]=useState<{ready:number;total:number}|null>(null);
 const first=useRef<HTMLButtonElement>(null),confirm=useRef<HTMLButtonElement>(null);
 const access=useRef<AbortController|null>(null),run=useRef<{cancel:AbortController;pause?:AbortController;session?:Session;manifest?:string;groups?:OfflineBookTransferGroup[]}|null>(null);
 const blocked=useRef(false),needsPreparation=useRef(false);
 useEffect(()=>{
  const controller=new AbortController();access.current=controller;
  void check(controller);
  return()=>{controller.abort();run.current?.cancel.abort();void run.current?.session?.store.close();run.current=null;};
 },[bookId,profile]);
 useEffect(()=>{if(phase==='consent')confirm.current?.focus();},[phase]);
 async function check(controller:AbortController){
  setPhase('checking');blocked.current=false;needsPreparation.current=false;setMessage('');setProgress(0);setSections(null);
  try{
   await offlineBookSigner(profile,controller.signal);
   const availability=await offlineBookAvailability(profile,bookId,controller.signal);
   controller.signal.throwIfAborted();needsPreparation.current=availability.requiresPreparation;setPhase(availability.available?'ready':'unsupported');
  }catch(error){if(!controller.signal.aborted){blocked.current=true;setPhase('error');setMessage(error instanceof OfflineSetupError?setupMessages[error.issue]:setupMessages.service);}}
 }
 async function start(){
  if(!access.current||access.current.signal.aborted||run.current?.pause)return;
  const controller=access.current;
  const entry=run.current??{cancel:new AbortController()};run.current=entry;
  const pause=new AbortController();entry.pause=pause;setMessage('');setPhase('preparing');
  const signal=AbortSignal.any([controller.signal,entry.cancel.signal,pause.signal]);
  try{
   if(!entry.session){
    const signer=await offlineBookSigner(profile,signal);
    entry.session=await openOfflineBookSession(profile,signer,signal);
    if(signal.aborted){await entry.session.store.close();entry.session=undefined;throw signal.reason;}
   }
   const session=entry.session,store=session.store;
   if((await store.getReady(bookId))?.kind!=='book'){
    const options={...session,profileId:profile,selected:true,signal,bookId};
    if(!entry.manifest){
     if(needsPreparation.current&&!entry.groups){
      const preparation=await waitForOfflineBookPreparation(
       profile,bookId,session.deviceId,AbortSignal.any([signal,store.accessSignal(profile)]),
      );
      signal.throwIfAborted();
      if(preparation.status==='unavailable'){
       if(preparation.reason==='source'){setMessage('This edition’s source audio could not be prepared. You can still listen online.');setPhase('unsupported');return;}
       if(preparation.reason==='limit'){setMessage('This edition is too large for an offline download. You can still listen online.');setPhase('unsupported');return;}
       setMessage('This audiobook is not ready yet. Retry to rejoin preparation without starting over.');setPhase('error');return;
      }
      entry.groups=preparation.groups;
     }
    }
    const groups=entry.groups;
    if(groups){
     setSections({ready:0,total:groups.length});setPhase('downloading');
     await downloadOfflineBookGroups({...options,groups,onProgress:(bytes,total,ready,all)=>{
      setProgress(total?bytes/total:0);setSections({ready,total:all});
     }});
     if((await store.getReady(bookId))?.kind!=='book')throw new OfflineSetupError('manifest');
    }else{
     const staged=entry.manifest?null:await store.resumeManifest(bookId,profile);
     if(staged?.selection.kind==='book'&&!staged.selection.group)entry.manifest=staged.token;
     try{entry.manifest=entry.manifest??await requestOfflineBookManifest(options);}
     catch{signal.throwIfAborted();throw new OfflineSetupError('manifest');}
     setPhase('downloading');
     await downloadOfflineBook({...options,manifestToken:entry.manifest,onProgress:(bytes,total)=>setProgress(total?bytes/total:0)});
     entry.manifest=undefined;
    }
   }
   signal.throwIfAborted();setPhase('setup');
   try{
    const old=await coldGrantStorage.read(profile);
    signal.throwIfAborted();
    if(old?.bookId&&old.bookId!==bookId.toLowerCase()){
     setMessage('Saved. Only one audiobook can open after Safari restarts. Your existing offline title is unchanged.');
    }else{
     if(!old?.bookId&&!await stageColdOfflineBookGrant({profileId:profile,deviceId:session.deviceId,bookId,personalBrowserConfirmed:true,signal}))throw Error('Offline setup unavailable');
     await installOfflinePage(signal);
     setMessage('Ready to open after restarting this browser.');
    }
   }catch{if(!signal.aborted)setMessage('Saved on this device. Reconnect and retry offline setup before closing this browser.');}
   signal.throwIfAborted();setPhase('saved');
  }catch(error){
   if(!controller.signal.aborted&&!entry.cancel.signal.aborted){
    if(!pause.signal.aborted)entry.groups=undefined;
    const storageFull=!pause.signal.aborted&&error instanceof DOMException&&error.name==='QuotaExceededError';
    setMessage(pause.signal.aborted?'Download paused. Verified parts were kept.':storageFull?'Not enough space for this audiobook. Remove a download or free up device space, then retry. Verified parts were kept.':error instanceof OfflineSetupError?setupMessages[error.issue]:'Download could not finish. Reconnect, check available device storage, and retry. Verified parts were kept.');
    setPhase(storageFull?'storage-full':'error');
   }
  }finally{if(entry.pause===pause)entry.pause=undefined;}
 }
 function choose(){
  if(!access.current)return;
  if(blocked.current){void check(access.current);return;}
  try{if(rememberedOfflineBookDevice(profile)||run.current){void start();return;}}
  catch{setPhase('error');setMessage(setupMessages.browser);return;}
  setPhase('consent');
 }
 const busy=phase==='preparing'||phase==='downloading'||phase==='setup';
 return <section className="offline-book-action" aria-label="Download audiobook">
  {phase==='consent'?<><p>Save this audiobook only if this browser is on your personal device and is not shared. Offline access expires.</p><div className="offline-book-buttons"><button ref={confirm} type="button" className="offline-primary" onClick={()=>void start()}>Download</button><button type="button" onClick={()=>{setPhase('ready');requestAnimationFrame(()=>first.current?.focus());}}>Cancel</button></div></>:
  phase==='saved'?<div className="offline-book-buttons"><strong>Downloaded</strong><Link to={downloadShelf}>View downloads</Link>{message.startsWith('Saved on this device.')&&<button onClick={()=>void start()}>Retry offline setup</button>}</div>:
  <div className="offline-book-buttons"><button ref={first} type="button" className="offline-primary" aria-describedby="offline-download-status" disabled={busy||phase==='checking'||phase==='unsupported'} onClick={choose}>{(phase==='error'||phase==='storage-full')?(blocked.current?'Check availability again':'Retry download'):phase==='preparing'?'Preparing audiobook…':phase==='setup'?'Setting up offline access…':busy?'Downloading…':'Download to device'}</button>{phase==='downloading'&&<button type="button" onClick={()=>run.current?.pause?.abort()}>Pause download</button>}{phase==='storage-full'&&<Link to={downloadShelf}>View downloads</Link>}</div>}
  {sections&&phase!=='saved'&&sections.ready>0&&<p>{sections.ready} of {sections.total} sections saved. {phase!=='storage-full'&&<Link to={downloadShelf}>View downloads</Link>}</p>}
  {phase==='downloading'&&<progress max={1} value={progress} aria-label="Audiobook download progress"/>}
  <p id="offline-download-status" role="status">{message||(phase==='checking'?'Checking download availability…':phase==='unsupported'?'This edition isn’t available to download yet. You can still listen online.':phase==='preparing'?(needsPreparation.current?'Preparing the chapters for download. Audio has not started saving to this device yet.':'Preparing a verified download…'):phase==='setup'?'Preparing offline access…':'')}</p>
 </section>;
}
