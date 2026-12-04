import {setupMessages} from './BookDownloadAction';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { usePlayback } from '../music/PlaybackProvider';
import { OfflineDevicePage } from './OfflineDevicePage';
import { offlineBookSigner, OfflineSetupError, type OfflineSetupIssue, openOfflineBookSession, rememberedOfflineBookDevice, revokeOfflineBookDevice } from './book-device-session';

type Session=Awaited<ReturnType<typeof openOfflineBookSession>>;
type SignerResult={signer:CryptoKey;issue?:never}|{signer?:never;issue:OfflineSetupIssue};
function useBookSigner(profile:string|undefined){
 const [state,setState]=useState<{profile:string;result:SignerResult}|null>(null);
 useEffect(()=>{
  if(!profile)return;
  const controller=new AbortController();
  void offlineBookSigner(profile,controller.signal).then(signer=>{if(!controller.signal.aborted)setState({profile,result:{signer}});},(error:unknown)=>{if(!controller.signal.aborted)setState({profile,result:{issue:error instanceof OfflineSetupError?error.issue:'response'}});});
  return ()=>controller.abort();
 },[profile]);
 return state?.profile===profile&&state?state.result:undefined;
}
export function OfflineBookLink({bookId,profile}:{bookId:string;profile:string}){
 const signer=useBookSigner(profile);
 return signer?.signer?<Link to={'/audiobooks/'+encodeURIComponent(bookId)+'/offline'}>Manage offline audiobook</Link>:null;
}
function DeviceSession({profile,bookId,signer}:{profile:string;bookId:string;signer:CryptoKey}){
 const [session,setSession]=useState<Session|null>(null),[busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
 const [personalDevice,setPersonalDevice]=useState(false);
 const [confirmRevoke,setConfirmRevoke]=useState(false);
 const [notice,setNotice]=useState<{message:string;failed:boolean}|null>(null);
 const deviceId=session?.deviceId??rememberedOfflineBookDevice(profile);
 const active=useRef<{request:AbortController;session?:Session}|null>(null);
 useEffect(()=>()=>{active.current?.request.abort();active.current?.session?.store.close();active.current=null;},[]);
 const open=async()=>{
  if(active.current||!personalDevice)return;
  const operation:{request:AbortController;session?:Session}={request:new AbortController()};active.current=operation;setBusy(true);setFailed(false);setNotice(null);
  try{const result=await openOfflineBookSession(profile,signer,operation.request.signal);
   if(operation.request.signal.aborted){result.store.close();return;}
   operation.session=result;setSession(result);
  }catch{if(!operation.request.signal.aborted){active.current=null;setFailed(true);}}
  finally{if(!operation.request.signal.aborted)setBusy(false);}
 };
 const revoke=async()=>{
  if(!deviceId||busy||!confirmRevoke)return;
  setConfirmRevoke(false);
  const previous=active.current?.session;
  const operation={request:new AbortController()};
  active.current=operation;setBusy(true);setNotice(null);setFailed(false);setSession(null);
  try{
   if(previous){await previous.store.close();}
   await revokeOfflineBookDevice(profile,deviceId,operation.request.signal);
   if(!operation.request.signal.aborted)setNotice({message:'Offline access revoked and downloads removed from this browser.',failed:false});
  }catch{
   if(!operation.request.signal.aborted)setNotice({message:'Could not finish revoking and clearing this browser. Reconnect and try again.',failed:true});
  }finally{
   if(!operation.request.signal.aborted){active.current=null;setBusy(false);}
  }
 };
 return <>
  {session?<OfflineDevicePage store={session.store} profileId={profile} downloadRequest={{kind:'book',bookId,leaseToken:session.leaseToken,signer,deviceKey:session.deviceKey,deviceId:session.deviceId}} />:
   <section><h1>Offline audiobook</h1><p>Offline downloads are for personal devices only. Anyone who can use this browser profile may be able to access saved downloads. Keep this page open while disconnected.</p><label><input type="checkbox" checked={personalDevice} disabled={busy} onChange={event=>setPersonalDevice(event.currentTarget.checked)} /> This browser profile is for my personal use and is not shared.</label><button type="button" disabled={busy||!personalDevice} onClick={()=>void open()}>Verify this device</button>{failed&&<p role="alert">This device could not be verified. No download started.</p>}</section>}
  {deviceId&&<button type="button" disabled={busy||confirmRevoke} onClick={()=>setConfirmRevoke(true)}>Revoke access and clear this device</button>}
  {confirmRevoke&&<section aria-labelledby="revoke-offline-device">
    <h2 id="revoke-offline-device">Revoke this offline device?</h2>
    <p>This removes verified offline downloads for this account on this browser and revokes this device online.</p>
    <button type="button" onClick={()=>setConfirmRevoke(false)}>Cancel</button>{' '}
    <button type="button" onClick={()=>void revoke()}>Confirm revoke and clear</button>
  </section>}
  {notice&&<p role={notice.failed?'alert':'status'}>{notice.message}</p>}
 </>;
}
export function OfflineBookRoute(){
 const {id}=useParams(),{memberAccess}=usePlayback(),profile=memberAccess?.session?.profileId,signer=useBookSigner(profile);
 if(!id||!profile)return null;
 return <><Link to={'/audiobooks/'+encodeURIComponent(id)}>Back to audiobook</Link>
  {signer===undefined?<p role="status">Checking offline audiobook access…</p>:signer.signer?<DeviceSession key={profile+':'+id} bookId={id} profile={profile} signer={signer.signer} />:<section><h1>Offline audiobooks unavailable</h1><p role="alert">{setupMessages[signer.issue]}</p></section>}</>;
}
