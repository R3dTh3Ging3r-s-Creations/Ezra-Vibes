import {useEffect,useRef,useState} from 'react';
import {stageColdOfflineBookGrant} from './book-device-session';
import {coldGrantStorage} from './cold-grant-storage';
import type {DeviceStore} from './device-store';

export function ColdBookSetup({profile,device,book,store}:{profile:string;device:string;book:string;store:DeviceStore}){
 const [consent,setConsent]=useState(false),[state,setState]=useState<'idle'|'busy'|'ready'|'error'>('idle');
 const active=useRef<AbortController|null>(null);
 useEffect(()=>{
  let current=true;
  void coldGrantStorage.read(profile).then(snapshot=>{
   if(current&&snapshot?.bookId===book.toLowerCase()&&snapshot.binding.deviceId===device&&state==='idle')setState('ready');
  }).catch(()=>{});
  return()=>{current=false;active.current?.abort();active.current=null;};
 },[profile,device,book]);
 async function prepare(){
  if(active.current||!consent)return;
  const controller=new AbortController();active.current=controller;setState('busy');
  try{
   const ready=await store.getReady(book);
   if(ready?.kind!=='book')throw Error('Verified audiobook unavailable');
   const signal=AbortSignal.any([controller.signal,store.accessSignal(profile)]);
   const saved=await stageColdOfflineBookGrant({profileId:profile,deviceId:device,bookId:book,personalBrowserConfirmed:consent,signal});
   if(!saved)throw Error('Setup unavailable');
   if(!signal.aborted)setState('ready');
  }catch{if(!controller.signal.aborted)setState('error');}
  finally{if(active.current===controller)active.current=null;}
 }
 return <section aria-labelledby="cold-book-setup">
  <h2 id="cold-book-setup">Open after restarting this browser</h2>
  <p>Only set this up on a personal browser. Offline access expires and cannot learn of a remote revoke until reconnecting.</p>
  {state==='ready'?<><a href="/offline-launch/">Open offline launch screen</a><p>Save and bookmark that page while connected. It will start locked when opened offline.</p></>:<>
   <label><input type="checkbox" checked={consent} disabled={state==='busy'} onChange={event=>setConsent(event.currentTarget.checked)}/> I confirm this browser is not shared.</label>
   <button type="button" disabled={!consent||state==='busy'} onClick={()=>void prepare()}>{state==='busy'?'Verifying offline setup…':'Prepare offline launch'}</button>
   {state==='error'&&<p role="alert">Offline launch setup did not complete. Reconnect and try again. If this browser has another offline setup, clear it first.</p>}
  </>}
 </section>;
}
