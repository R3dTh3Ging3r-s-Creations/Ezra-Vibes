import {localAccounts} from '../app/local-account-api';
import {adminFetch} from './admin-api';
import {useEffect,useRef,useState} from 'react';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

type Kind='track'|'audiobook';
type Selection={id:string;reviewId:string;kind:Kind;title:string;fingerprint:string};
type Status={id:string;reviewId:string;kind:Kind;state:'requested'|'admitted'|'completed'|'denied';catalogId:string|null};
const root='/api/admin/uploads/publication-requests';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha=/^[a-f0-9]{64}$/;
const stateText:Record<Status['state'],string>={
 requested:'Waiting for an operator. Nothing was published.',
 admitted:'The operator took the request. Publication has not been confirmed.',
 completed:'Published to the library.',
 denied:'Request denied. Nothing was published by this request.',
};
function parseStatus(value:unknown,id:string,selection?:Selection):Status{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error();
 const row=value as Status;
 if(row.id!==id||!uuid.test(row.reviewId)||(row.kind!=='track'&&row.kind!=='audiobook')||
  !Object.hasOwn(stateText,row.state)||(row.state==='completed'?(typeof row.catalogId!=='string'||!uuid.test(row.catalogId)):row.catalogId!==null)||
  selection&&(row.kind!==selection.kind||row.reviewId!==selection.reviewId))throw Error();
 return {id:row.id,reviewId:row.reviewId,kind:row.kind,state:row.state,catalogId:row.catalogId};
}

export function usePublicationRequests(profile:string,permitted=true,allowLookup=permitted){
 const [enabled,setEnabled]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
 const [selection,setSelection]=useState<Selection|null>(null),[status,setStatus]=useState<Status|null>(null),[lookup,setLookup]=useState('');
 const current=useRef<AbortController|null>(null);
 async function fetchJson(path:string,abort:AbortController,body?:object){
  const requestGeneration=captureMemberRequestGeneration();
  const response=await adminFetch(root+path,{credentials:'same-origin',cache:'no-store',redirect:'error',signal:abort.signal,
   headers:{'X-Expected-Profile-Id':profile,...(body?{'Content-Type':'application/json'}:{})},
   ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  const json=await response.json().catch(()=>null);
  if(abort.signal.aborted)throw Error();
  if(response.status===401||(!body&&response.status===403)||json?.code==='PROFILE_CHANGED'){
   setEnabled(false);setSelection(null);setStatus(null);
   if(!localAccounts)window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));
  }
  return {response,json};
 }
 useEffect(()=>{
  if(!permitted){current.current?.abort();current.current=null;setEnabled(allowLookup);setBusy(false);setStatus(null);setSelection(null);setLookup('');setMessage('');return;}
  const abort=new AbortController();
  void fetchJson('/availability',abort).then(({response,json})=>{
   if(!abort.signal.aborted)setEnabled(response.ok&&json?.requestsEnabled===true);
  }).catch(()=>{});
  return()=>{abort.abort();current.current?.abort();};
 },[profile,permitted,allowLookup]);
 async function run(action:(abort:AbortController)=>Promise<void>,failure:string){
  if(current.current)return;
  const abort=new AbortController();current.current=abort;setBusy(true);setMessage('');
  try{await action(abort);}catch{if(!abort.signal.aborted)setMessage(failure);}
  finally{current.current=null;if(!abort.signal.aborted)setBusy(false);}
 }
 async function select(kind:Kind,reviewId:string,title:string){
  await run(async abort=>{
   const {response,json}=await fetchJson(`/approval/${kind}/${reviewId}`,abort);
   if(!response.ok||json?.kind!==kind||json?.reviewId!==reviewId||typeof json?.fingerprint!=='string'||!sha.test(json.fingerprint))throw Error();
   setSelection({id:crypto.randomUUID(),kind,reviewId,title,fingerprint:json.fingerprint});
  },'This approval could not be verified. Refresh approved uploads and try again.');
 }
 async function submit(){
  if(!permitted||!selection)return;
  const selected=selection;
  await run(async abort=>{
   const {id,kind,reviewId,fingerprint}=selected;
   const {response,json}=await fetchJson('',abort,{id,kind,reviewId,fingerprint});
   if(response.status===409&&json?.code!=='PROFILE_CHANGED'){
    setSelection(null);setMessage('The approval changed or a request is already open. Refresh the approved uploads before trying again.');return;
   }
   if(!response.ok)throw Error();
   setStatus(parseStatus(json,id,selected));setLookup(id);setSelection(null);
  },'Could not confirm that the request was saved. Retry this same request, or check its reference before leaving.');
 }
 async function check(id=lookup.trim().toLowerCase()){
  if(!allowLookup)return;
  if(!uuid.test(id)){setMessage('Enter a valid publication request reference.');return;}
  await run(async abort=>{
   setStatus(null);
   const {response,json}=await fetchJson('/'+id,abort);
   if(!response.ok)throw Error();
   setStatus(parseStatus(json,id));setLookup(id);
  },'No request could be confirmed for that reference and signed-in account.');
 }
 return {enabled,canCreate:enabled&&permitted,canLookup:enabled&&allowLookup,busy,message,selection,status,lookup,setLookup,select,submit,check,cancel:()=>{setSelection(null);setMessage('');}};
}

export function PublicationRequestControls({controls:c,onCancel}:{controls:ReturnType<typeof usePublicationRequests>;onCancel:()=>void}){
 const cancel=useRef<HTMLButtonElement>(null);
 const selected=c.selection?.id;
 useEffect(()=>{if(selected)cancel.current?.focus();},[selected]);
 return <section className="review-card" aria-label="Publication requests">
  <h4>Publication requests</h4>
  <p>A request does not publish anything. An operator must accept it separately.</p>
  {c.selection&&<div role="group" aria-label="Confirm publication request" onKeyDown={event=>{if(event.key==='Escape'&&!c.busy){event.preventDefault();onCancel();}}}>
   <p>Request publication for <strong>{c.selection.title}</strong>?</p>
   <p>Request reference: <code>{c.selection.id}</code></p>
   <div className="review-actions">
    <button ref={cancel} type="button" disabled={c.busy} onClick={onCancel}>Cancel</button>
    <button type="button" disabled={c.busy} onClick={()=>void c.submit()}>Confirm request</button>
   </div>
  </div>}
  {c.canLookup&&<form className="review-actions" onSubmit={event=>{event.preventDefault();void c.check();}}>
   <label>Publication request reference <input value={c.lookup} onChange={event=>c.setLookup(event.target.value)} spellCheck={false} maxLength={50}/></label>
   <button disabled={c.busy} type="submit">Check request status</button>
  </form>}
  {c.status&&<div role="status">
   <p>{stateText[c.status.state]}</p>
   <p>Request: <code>{c.status.id}</code></p>
   {c.status.catalogId&&<p>Catalog receipt: <code>{c.status.catalogId}</code></p>}
  </div>}
  {c.message&&<p role="alert" className="review-error">{c.message}</p>}
 </section>;
}
