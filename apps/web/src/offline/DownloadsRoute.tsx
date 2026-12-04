import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {usePlayback} from '../music/PlaybackProvider';
import {offlineBookSigner,OfflineSetupError,openOfflineBookSession,rememberedOfflineBookDevice,revokeOfflineBookDevice,stageColdOfflineBookGrant} from './book-device-session';
import {offlineBookPilot,offlinePageReady,installOfflinePage,setupMessages} from './BookDownloadAction';
import {OfflineDevicePage} from './OfflineDevicePage';
import {coldGrantStorage} from './cold-grant-storage';

function Shelf({profile}:{profile:string}){
 type Session=Awaited<ReturnType<typeof openOfflineBookSession>>;
 const [state,setState]=useState<{status:'loading'|'empty'|'error';message?:string}|{status:'ready';session:Session;restartBookId:string|null}>({status:'loading'});
 const [attempt,setAttempt]=useState(0);
 const [revoking,setRevoking]=useState(false),[notice,setNotice]=useState('');
 const revokeDialog=useRef<HTMLDialogElement>(null),revokeTrigger=useRef<HTMLButtonElement>(null);
 const cancelButton=useRef<HTMLButtonElement>(null),emptyHeading=useRef<HTMLHeadingElement>(null);
 const revokePending=useRef(false),focusClearedShelf=useRef(false);
 useLayoutEffect(()=>{
  if(state.status==='empty'&&focusClearedShelf.current){
   focusClearedShelf.current=false;
   emptyHeading.current?.focus();
  }
 },[state.status]);
 function openRevoke(){
  const dialog=revokeDialog.current;
  if(!dialog||dialog.open||repairing.current||revokePending.current)return;
  dialog.showModal();
  cancelButton.current?.focus();
 }
 function closeRevoke(){
  revokeDialog.current?.close();
  revokeTrigger.current?.focus();
 }
 const lifetime=useRef<AbortSignal|null>(null);
 const repairing=useRef(false);
 const [repairBusy,setRepairBusy]=useState(false);
 useEffect(()=>{
  const controller=new AbortController();lifetime.current=controller.signal;let current:Session|undefined;
  void (async()=>{
   try{
    if(!rememberedOfflineBookDevice(profile)){setState({status:'empty'});return;}
    const signer=await offlineBookSigner(profile,controller.signal);
    current=await openOfflineBookSession(profile,signer,controller.signal);
    if(controller.signal.aborted){await current.store.close();return;}
    const verified=current;
    setState({status:'ready',session:verified,restartBookId:null});
    // This device's verified audio is useful even if the browser stalls
    // while checking whether the separate cold-start shell is ready.
    void (async()=>{
     const cold=await coldGrantStorage.read(profile);
     const bookId=cold?.bookId;
     if(!bookId||cold.binding.deviceId!==verified.deviceId||controller.signal.aborted||!await offlinePageReady())return;
     if(controller.signal.aborted||(await verified.store.getReady(bookId))?.kind!=='book')return;
     if(!controller.signal.aborted)setState(state=>state.status==='ready'&&state.session===verified&&!state.restartBookId
      ?{...state,restartBookId:bookId}:state);
    })().catch(()=>{});
   }catch(error){
    if(!controller.signal.aborted)setState({status:'error',message:error instanceof OfflineSetupError?setupMessages[error.issue]:'Reconnect through Members to verify and open this device’s downloads.'});
   }
  })();
  return()=>{controller.abort();void current?.store.close();};
 },[profile,attempt]);
 async function repair(bookId:string){
  const lifetimeSignal=lifetime.current;
  if(state.status!=='ready'||repairing.current||revoking||!lifetimeSignal||lifetimeSignal.aborted)return;
  const {session}=state;
  repairing.current=true;setRepairBusy(true);setNotice('');
  try{
   const signal=AbortSignal.any([lifetimeSignal,session.store.accessSignal(profile)]);
   if((await session.store.getReady(bookId))?.kind!=='book')throw Error('Saved book unavailable');
   const selected=await coldGrantStorage.read(profile);
   if(selected?.bookId&&selected.bookId!==bookId){
    if(!signal.aborted)setNotice('Another audiobook is already set up to reopen. That selection was not changed.');
    return;
   }
   await installOfflinePage(signal,true);
   if(!await stageColdOfflineBookGrant({profileId:profile,deviceId:session.deviceId,bookId,personalBrowserConfirmed:true,signal,renewSameBook:true}))throw Error('Offline setup unavailable');
   if(!signal.aborted){
    setState(current=>current.status==='ready'&&current.session===session?{...current,restartBookId:bookId}:current);
    setNotice('Offline player is ready. Your saved audio was not downloaded again.');
   }
  }catch{if(!lifetimeSignal.aborted)setNotice('Offline setup could not finish. Close any other offline player tabs, reconnect through Members, and try again. Your downloads were not removed.');}
  finally{repairing.current=false;if(!lifetimeSignal.aborted)setRepairBusy(false);}
 }
 async function revoke(){
  const signal=lifetime.current;
  if(state.status!=='ready'||!revokeDialog.current?.open||revokePending.current||repairing.current||!signal||signal.aborted)return;
  revokePending.current=true;setRevoking(true);setNotice('');
  let cleared=false;
  try{
   await revokeOfflineBookDevice(profile,state.session.deviceId,signal);
   await state.session.store.close();
   if(!signal.aborted){
    cleared=true;focusClearedShelf.current=true;
    setState({status:'empty'});setNotice('Offline access revoked and downloads removed from this browser.');
   }
  }catch{if(!signal.aborted)setNotice('Could not finish clearing this browser. Reconnect and try again.');}
  finally{
   revokePending.current=false;
   if(!signal.aborted){
    setRevoking(false);
    if(!cleared)closeRevoke();
   }
  }
 }
 return <section className="audiobook-library offline-shelf">
  <Link to="/audiobooks">Browse audiobooks</Link>
  {state.status==='ready'?<>
   <OfflineDevicePage store={state.session.store} profileId={profile} shelf restartBookId={state.restartBookId} repairRestart={repair} repairBusy={repairBusy} />
   <details className="offline-shelf-settings">
    <summary>Device settings</summary>
    <button ref={revokeTrigger} type="button" aria-haspopup="dialog" disabled={repairBusy} onClick={openRevoke}>Revoke access and clear this device</button>
   </details>
   <dialog ref={revokeDialog} aria-labelledby="revoke-device-title" aria-describedby="revoke-device-details" aria-busy={revoking}
    onCancel={event=>{event.preventDefault();if(!revokePending.current)closeRevoke();}}>
    <h2 id="revoke-device-title">Revoke access on this device?</h2>
    <p id="revoke-device-details">Remove all offline downloads from this browser and revoke this device?</p>
    <div className="offline-book-buttons">
     <button ref={cancelButton} type="button" disabled={revoking} onClick={closeRevoke}>Cancel</button>
     <button type="button" disabled={revoking||repairBusy} onClick={()=>void revoke()}>{revoking?'Revoking and clearing…':'Confirm revoke and clear'}</button>
    </div>
   </dialog>
  </>:<>
   <h1 ref={emptyHeading} tabIndex={-1}>Downloads</h1><p>Saved on this device</p>
   {state.status==='loading'?<p role="status">Checking downloads…</p>:state.status==='empty'?<p>No audiobooks downloaded on this device yet.</p>:<><p role="alert">{state.message}</p><button type="button" onClick={()=>{setState({status:'loading'});setAttempt(value=>value+1);}}>Try again</button></>}
  </>}
  {notice&&<p role="status">{notice}</p>}
 </section>;
}
export function DownloadsRoute(){
 const profile=usePlayback().memberAccess?.session?.profileId;
 return offlineBookPilot&&profile?<Shelf key={profile} profile={profile}/>:<section><h1>Downloads</h1><p>Offline downloads are not enabled for this Members session.</p><Link to="/audiobooks">Browse audiobooks</Link></section>;
}
