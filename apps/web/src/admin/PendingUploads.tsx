import {QueueDetail} from './QueueDetail';
import {canAdminOperation,type Principal} from '../app/local-account-api';
import {adminFetch} from './admin-api';
import {useEffect,useRef,useState} from 'react';
import {usePlayback} from '../music/PlaybackProvider';
import {PendingBooks} from './PendingBooks';
import {ApprovedPublicationQueue} from './ApprovedPublicationQueue';
import {memberUploadsEnabled} from '../uploads/member-upload-feature';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
import {DecisionReceipt,ReviewConfirmation,reviewTitle,useReviewFailure,useReviewReceipt,type Decision} from './upload-review-controls';
import './upload-review.css';

type Item={id:string;ownerId:string;kind:'track'|'audiobook';title:string;filename?:string;createdAt:string};
type Page={items:Item[];nextCursor:string|null;decisionsEnabled?:boolean};
const stamp=(value:string)=>{const date=new Date(value);return Number.isNaN(date.getTime())?'':date.toLocaleString();};
export function PendingUploads(){
 const profile=usePlayback().memberAccess?.session?.profileId;
 return profile?<div className="resumable-review" key={profile}>
  <header className="review-intro"><p className="review-eyebrow">Library intake</p>
   <h2>Resumable uploads</h2><p>Review private submissions before they reach the library. Approval records a decision; publication is separate.</p>
  </header>
  <ProfilePendingUploads profile={profile}/>{memberUploadsEnabled&&<PendingBooks profile={profile}/>}
  <ApprovedPublicationQueue profile={profile}/>
 </div>:null;
}
export function ProfilePendingUploads({profile,user}:{profile:string;user?:Principal}){
 const [page,setPage]=useState<Page|null>(null),[cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]),[error,setError]=useState('');
 const generation=useRef(0),controller=useRef<AbortController|null>(null),trigger=useRef<HTMLButtonElement|null>(null);
 const [reload,setReload]=useState(0),[busy,setBusy]=useState(false);
 const [choice,setChoice]=useState<{id:string;decision:Decision}|null>(null);
 const result=useReviewReceipt(profile,'files'),failure=useReviewFailure();
 useEffect(()=>()=>controller.current?.abort(),[]);
 function denied(requestGeneration:number){
  if(user){setPage(null);setChoice(null);result.dismiss();setError('Owner access changed. Check your account and refresh this queue.');}
  else window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));
 }
 function cancel(){
  setChoice(null);
  const button=trigger.current;requestAnimationFrame(()=>button?.focus());
 }
 const permitted=(action:Decision)=>user?canAdminOperation(user,'resumable.files.'+action):page?.decisionsEnabled===true;
 function refresh(){setChoice(null);failure.setError('');setReload(value=>value+1);}
 async function decide(item:Item,decision:Decision){
  if(controller.current||!permitted(decision)||choice?.id!==item.id||choice.decision!==decision)return;
  const abort=new AbortController(),requestGeneration=captureMemberRequestGeneration();
  controller.current=abort;setBusy(true);failure.setError('');
  try{
   const response=await adminFetch(`/api/admin/uploads/pending/${encodeURIComponent(item.id)}/${decision}`,{method:'POST',headers:{'X-Expected-Profile-Id':profile},credentials:'same-origin',cache:'no-store',signal:abort.signal,redirect:'error'});
   if(!response.ok){
    const body=await response.json().catch(()=>null) as {code?:string}|null;
    if(abort.signal.aborted)return;
    if(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED')denied(requestGeneration);
    throw Error();
   }
   if(decision==='approve'){
    const receipt=await response.json() as {reviewId?:string;state?:string};
    if(receipt.reviewId!==item.id||receipt.state!=='approved_unpublished')throw Error();
   }else if(response.status!==204)throw Error();
   if(!abort.signal.aborted){setChoice(null);result.acknowledge(decision,reviewTitle(item.title,item.filename));setReload(value=>value+1);}
  }catch{if(!abort.signal.aborted){setChoice(null);failure.setError('Decision unconfirmed. Refresh the queue before retrying.');}}
  finally{if(!abort.signal.aborted){controller.current=null;setBusy(false);}}
 }
 useEffect(()=>{
  if(!profile)return;const abort=new AbortController(),current=++generation.current;setPage(null);setError('');const query=new URLSearchParams({limit:'20'});if(cursor)query.set('cursor',cursor);
  void (async()=>{const requestGeneration=captureMemberRequestGeneration();const response=await adminFetch(`/api/admin/uploads/pending?${query}`,{headers:{'X-Expected-Profile-Id':profile},credentials:'same-origin',cache:'no-store',signal:abort.signal,redirect:'error'});
   if(abort.signal.aborted)throw new DOMException('Request superseded','AbortError');
   if(!response.ok){const body=await response.json().catch(()=>null) as {code?:string}|null;if(abort.signal.aborted)throw new DOMException('Request superseded','AbortError');if(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED')denied(requestGeneration);throw Error('Could not load the upload queue. Refresh to try again.');}
   return await response.json() as Page;
  })().then(value=>{if(!abort.signal.aborted&&current===generation.current)setPage(value);}).catch(reason=>{if(!abort.signal.aborted&&current===generation.current)setError((reason as Error).message);});
  return()=>{abort.abort();generation.current++;};
 },[profile,cursor,reload]);
 const renderRow=(item:Item)=>{
    const title=reviewTitle(item.title,item.filename);
    return <li className="review-card" key={item.id}>
     <div className="review-card-heading"><div><h4>{title}</h4><p>{item.kind==='track'?'Music':'Audiobook'} · Profile {item.ownerId.slice(0,8)} · {item.id.slice(0,8)}{stamp(item.createdAt)?' · '+stamp(item.createdAt):''}</p></div><span className="review-badge">Pending review</span></div>
     {item.filename&&title!==item.filename&&<p>File: {item.filename}</p>}
     {(permitted('approve')||permitted('reject'))&&<div className="review-actions">
      {permitted('approve')&&<button type="button" className="review-primary"  disabled={busy||!!failure.error} onClick={event=>{trigger.current=event.currentTarget;setChoice({id:item.id,decision:'approve'});}}>Approve upload</button>}
      {permitted('reject')&&<button type="button" className="review-danger"  disabled={busy||!!failure.error} onClick={event=>{trigger.current=event.currentTarget;setChoice({id:item.id,decision:'reject'});}}>Reject upload</button>}
     </div>}
     {choice?.id===item.id&&<ReviewConfirmation key={choice.decision} decision={choice.decision} kind="upload" label={title} busy={busy} onCancel={cancel} onConfirm={()=>void decide(item,choice.decision)}/>}
    </li>;
};
 return <section className="review-panel" aria-labelledby="pending-files-title">
  <header className="review-section-header"><div><p className="review-eyebrow">Single-file submissions</p>
   <h3 id="pending-files-title">Individual uploads</h3>
   <p>{page&&!permitted('approve')&&!permitted('reject')?'The queue is read-only right now.':'Review a music track or a single-file audiobook.'}</p></div>
   <button type="button" onClick={refresh} disabled={busy}>Refresh uploads</button>
  </header>
  <DecisionReceipt result={result} kind="upload"/>
  {failure.error&&<p className="review-error" role="alert" tabIndex={-1} ref={failure.focus}>{failure.error}</p>}
  {error&&<p className="review-error" role="alert">{error}</p>}
  {!page&&!error&&<p className="review-empty" role="status">Loading uploads…</p>}
  {page&&<>{page.items.length?<><p className="review-count">{page.items.length} pending {page.items.length===1?'upload':'uploads'}{page.nextCursor||back.length?' shown':''}</p>
{user?<QueueDetail items={page.items} label="Individual files" describe={item=>reviewTitle(item.title,item.filename)} render={renderRow}/>:<ul className="review-list">{page.items.map(renderRow)}</ul>}</>:<div className="review-empty"><strong>No individual uploads are waiting for review.</strong><p>New submissions will appear here after the member sends them for review.</p></div>}
   {!!(back.length||page.nextCursor)&&<nav className="review-actions" aria-label="Pending upload pages">
    <button type="button" disabled={busy||!back.length} onClick={()=>{setChoice(null);setCursor(back.at(-1));setBack(value=>value.slice(0,-1));}}>Previous</button>
    <button type="button" disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){setChoice(null);setBack(value=>[...value,cursor]);setCursor(page.nextCursor);}}}>Next</button>
   </nav>}
  </>}
 </section>;
}
