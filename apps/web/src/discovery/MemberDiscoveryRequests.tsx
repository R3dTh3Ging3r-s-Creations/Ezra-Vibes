import {useEffect,useId,useRef,useState,type FormEvent} from 'react';
import {loadDiscoveryRequests,submitDiscoveryRequest,withdrawDiscoveryRequest,type DiscoveryRequest,type SuggestionKind} from './suggestion-api';

const empty={kind:'music' as SuggestionKind,title:'',category:'',notes:''};
export function MemberDiscoveryRequests({profile}:{profile:string}){
 const panel=useId();
 const [open,setOpen]=useState(false),[items,setItems]=useState<DiscoveryRequest[]|null>(null);
 const [form,setForm]=useState(empty),[error,setError]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 const [confirmId,setConfirmId]=useState<string|null>(null);
 const active=useRef<AbortController|null>(null),retry=useRef<{key:string;id:string}|null>(null);
 useEffect(()=>()=>active.current?.abort(),[]);
 async function run(operation:(signal:AbortSignal)=>Promise<void>){
  if(active.current)return;
  const controller=new AbortController();active.current=controller;setBusy(true);setError('');setNotice('');
  try{await operation(controller.signal);}catch(e){if(!controller.signal.aborted)setError((e as Error).message);}
  finally{if(active.current===controller)active.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 function load(){
  setOpen(true);
  return run(async signal=>{const result=await loadDiscoveryRequests(profile,signal);if(!signal.aborted)setItems(result.items);});
 }
 function submit(event:FormEvent){
  event.preventDefault();
  const draft={...form,title:form.title.trim(),category:form.category.trim(),notes:form.notes.trim()};
  if(!draft.title||!draft.category){setError('Enter a title and category.');return;}
  const key=JSON.stringify(draft);
  return run(async signal=>{
   const id=retry.current?.key===key?retry.current.id:crypto.randomUUID();retry.current={key,id};
   const saved=await submitDiscoveryRequest(profile,{id,...draft},signal);
   if(signal.aborted)return;
   setItems(previous=>[saved,...(previous??[]).filter(item=>item.id!==saved.id)]);
   retry.current=null;setForm(empty);setNotice('Request saved privately.');
  });
 }
 function withdraw(id:string){
  return run(async signal=>{
   await withdrawDiscoveryRequest(profile,id,signal);
   if(!signal.aborted){setItems(previous=>previous?.filter(item=>item.id!==id)??[]);setConfirmId(null);setNotice('Request withdrawn.');}
  });
 }
 return <section className="discovery-requests" aria-label="Private content requests">
  <h2>Request something to find</h2>
  <p>Only you and Ezra Audio administrators can see your requests. Requests do not add content, grant access or contact a provider.</p>
  <button aria-expanded={open} aria-controls={panel} onClick={()=>{
   if(open){setOpen(false);return;}
   if(items)setOpen(true);else void load();
  }}>{open?'Hide my requests':'Open my requests'}</button>
  <div id={panel} hidden={!open}>{open&&<>
   {busy&&!items&&<p role="status">Loading your requests…</p>}
   {error&&<p role="alert">{error}{!items&&<> <button disabled={busy} onClick={()=>void load()}>Retry</button></>}</p>}
   {notice&&<p role="status">{notice}</p>}
   {items&&<>
    <form onSubmit={event=>void submit(event)}>
     <fieldset disabled={busy}><legend>New private request</legend><div className="discovery-request-fields">
      <label>Request type <select value={form.kind} onChange={event=>setForm({...form,kind:event.target.value as SuggestionKind})}><option value="music">Music</option><option value="audiobook">Audiobook</option><option value="podcast">Podcast</option></select></label>
      <label>Requested title <input required maxLength={200} value={form.title} onChange={event=>setForm({...form,title:event.target.value})}/></label>
      <label>Request category <input required maxLength={80} value={form.category} onChange={event=>setForm({...form,category:event.target.value})}/></label>
      <label>Notes (optional) <input maxLength={500} value={form.notes} onChange={event=>setForm({...form,notes:event.target.value})}/></label>
      <button disabled={items.length>=25} className="discovery-request-submit">Send private request</button>
      </div>
     </fieldset>
    </form>
    {items.length>=25&&<p>You have 25 requests. Withdraw one to make space.</p>}
    {!items.length?<p>No private requests yet.</p>:<ul className="discovery-request-list">{items.map(item=><li key={item.id}><strong>{item.title}</strong> · {item.kind} · {item.category}{item.notes&&<p>{item.notes}</p>} <button disabled={busy} aria-expanded={confirmId===item.id} onClick={()=>setConfirmId(confirmId===item.id?null:item.id)}>Withdraw {item.title}</button>
    {confirmId===item.id&&<div role="group" aria-label={`Withdraw ${item.title}?`}>
     <p>This removes the request from your list and from administrator review.</p>
     <button disabled={busy} onClick={()=>setConfirmId(null)}>Keep request</button>{' '}
     <button disabled={busy} onClick={()=>void withdraw(item.id)}>Confirm withdrawal</button>
    </div>}
    </li>)}</ul>}
   </>}
  </>}</div>
 </section>;
}
