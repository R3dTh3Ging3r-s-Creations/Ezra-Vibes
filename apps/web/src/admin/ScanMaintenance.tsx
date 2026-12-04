import {useEffect,useRef,useState} from 'react';
import {AdminRequestError,adminRequest} from './admin-api';

interface Status {paused:boolean;admitting:number;running:number;queued:number;durableBusy:boolean;drained:boolean}
const valid=(token:string|null):token is string=>!!token&&/^[a-f0-9]{64}$/.test(token);
function createToken():string{return Array.from(crypto.getRandomValues(new Uint8Array(32)),byte=>byte.toString(16).padStart(2,'0')).join('');}

/** The owner token stays in this tab's session storage and is never placed in
 * a URL. A different admin or tab cannot accidentally reopen admission. */
export function ScanMaintenance({profileId}:{profileId:string}){
 const [status,setStatus]=useState<Status|null>(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
 const key=`scan-maintenance:${profileId}`;
 const owner=useRef<string|null>(null),generation=useRef(0),revision=useRef(0),working=useRef(false);
 useEffect(()=>{
  let token:string|null=null;try{token=sessionStorage.getItem(key);}catch{/* In-memory ownership is still usable in this tab. */}
  owner.current=valid(token)?token:null;const controller=new AbortController();const current=++generation.current;let timer:ReturnType<typeof setTimeout>|undefined;
  const refresh=async()=>{
   const seen=revision.current;
   try{const value=await adminRequest<Status>('/api/admin/scan-maintenance',{signal:controller.signal,headers:{'X-Expected-Profile-Id':profileId}});if(!controller.signal.aborted&&current===generation.current&&seen===revision.current)setStatus(value);}
   catch(error){if(!controller.signal.aborted&&current===generation.current){if(error instanceof AdminRequestError&&([401,403].includes(error.status)||error.code==='PROFILE_CHANGED'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration:error.requestGeneration}}));else setMessage('Scan maintenance status is unavailable.');}}
   if(!controller.signal.aborted)timer=setTimeout(refresh,5000);
  };
  void refresh();return()=>{++generation.current;controller.abort();if(timer)clearTimeout(timer);};
 },[key,profileId]);
 async function change(paused:boolean){
  if(working.current||!profileId)return;working.current=true;++revision.current;const current=generation.current;setBusy(true);setMessage('');
  try{
   const token=owner.current??(paused?createToken():null);if(!token){setMessage('This maintenance session is controlled from another tab or the server.');return;}
   if(paused){owner.current=token;try{sessionStorage.setItem(key,token);}catch{/* Keep ownership in this tab until it closes. */}}
   const value=await adminRequest<Status>('/api/admin/scan-maintenance',{method:'POST',headers:{'X-Expected-Profile-Id':profileId},body:JSON.stringify({paused,token})});
   if(current!==generation.current)return;
   setStatus(value);if(!paused){owner.current=null;try{sessionStorage.removeItem(key);}catch{}}
   setMessage(paused?'New scans are paused. Existing scans will finish.':'New scans can start again.');
  }catch(error){if(current===generation.current){if(error instanceof AdminRequestError&&([401,403].includes(error.status)||error.code==='PROFILE_CHANGED'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration:error.requestGeneration}}));else setMessage((error as Error).message||'Could not change scan maintenance.');}}
  finally{working.current=false;if(current===generation.current)setBusy(false);}
 }
 return <section aria-label="Scan maintenance" className="admin-card"><h3>Scan maintenance</h3>
  <p>Pause new scans before planned service maintenance. Scans already accepted keep running; wait until they finish before restarting the app.</p>
  {status?<><p role="status">{status.paused?(status.drained?'Paused — all accepted scans have finished.':`Paused — ${status.running} running, ${status.queued} waiting${status.durableBusy||status.admitting?' and another admission or worker active':''}.`):'New scans can start.'}</p>
   {status.paused?<button type="button" disabled={busy||!owner.current} onClick={()=>void change(false)}>Resume new scans</button>:<button type="button" disabled={busy} onClick={()=>void change(true)}>Pause new scans</button>}
   {status.paused&&!owner.current&&<p>This maintenance session is controlled from another tab or the server.</p>}</>:<p>Checking scan maintenance…</p>}
  {message&&<p role="status">{message}</p>}
 </section>;
}
