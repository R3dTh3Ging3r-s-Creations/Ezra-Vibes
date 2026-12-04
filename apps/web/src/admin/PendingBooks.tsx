import {QueueDetail} from './QueueDetail';
import {canAdminOperation,type Principal} from '../app/local-account-api';
import {useEffect,useRef,useState} from 'react';
import {AdminRequestError,adminRequest} from './admin-api';
import {DecisionReceipt,ReviewConfirmation,reviewTitle,useReviewFailure,useReviewReceipt,type Decision} from './upload-review-controls';

type Book={id:string;manifestSha256:string;chapters:string[];chapterFiles?:string[]};
type Page={items:Book[];more:boolean};
const endpoint='/api/admin/uploads/audiobook-groups';
const bookTitle=(book:Book)=>reviewTitle(book.chapters[0]??'',book.chapterFiles?.[0]);

export function PendingBooks({profile,user}:{profile:string;user?:Principal}){
 const [page,setPage]=useState<Page|null>(null),[loadError,setLoadError]=useState('');
 const [reload,setReload]=useState(0),[busy,setBusy]=useState(false);
 const [choice,setChoice]=useState<{id:string;decision:Decision}|null>(null);
 const active=useRef<AbortController|null>(null),trigger=useRef<HTMLButtonElement|null>(null);
 const result=useReviewReceipt(profile,'books'),failure=useReviewFailure();
 function report(reason:unknown){
  if(reason instanceof AdminRequestError&&([401,403].includes(reason.status)||reason.code==='PROFILE_CHANGED')){
   if(user){setPage(null);setChoice(null);result.dismiss();setLoadError('Owner access changed. Check your account and refresh this queue.');}
   else window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration:reason.requestGeneration}}));
  }
 }
 useEffect(()=>{
  const controller=new AbortController();
  setPage(null);setLoadError('');
  void adminRequest<Page>(endpoint,{signal:controller.signal,headers:{'X-Expected-Profile-Id':profile},redirect:'error'})
   .then(data=>{if(!controller.signal.aborted)setPage(data);})
   .catch(reason=>{if(!controller.signal.aborted){report(reason);setLoadError('Could not load the audiobook queue. Refresh to try again.');}});
  return()=>controller.abort();
 },[profile,reload]);
 useEffect(()=>()=>active.current?.abort(),[]);
 function cancel(){
  setChoice(null);
  const button=trigger.current;requestAnimationFrame(()=>button?.focus());
 }
 async function decide(book:Book,decision:Decision){
  if(active.current||choice?.id!==book.id||choice.decision!==decision)return;
  const controller=new AbortController();active.current=controller;setBusy(true);failure.setError('');
  try{
   const receipt=await adminRequest<{id:string;state:string;manifestSha256:string}>(endpoint+'/'+encodeURIComponent(book.id)+'/decision',{
    method:'POST',signal:controller.signal,headers:{'X-Expected-Profile-Id':profile},redirect:'error',body:JSON.stringify({decision,manifestSha256:book.manifestSha256})});
   if(receipt.id!==book.id||receipt.manifestSha256!==book.manifestSha256||receipt.state!==(decision==='approve'?'approved_unpublished':'rejected'))throw Error('Unexpected receipt');
   if(!controller.signal.aborted){setChoice(null);result.acknowledge(decision,bookTitle(book));setReload(n=>n+1);}
  }catch(reason){if(!controller.signal.aborted){report(reason);setChoice(null);failure.setError('Decision unconfirmed. Refresh the queue before retrying.');}}
  finally{if(!controller.signal.aborted){active.current=null;setBusy(false);}}
 }
 const renderRow=(book:Book)=><li className="review-card" key={book.id}>
    <div className="review-card-heading"><div><h4>{bookTitle(book)}</h4><p>{book.chapters.length} chapters</p></div><span className="review-badge">Pending review</span></div>
    <ol className="review-chapters">{book.chapters.map((title,i)=>{
     const filename=book.chapterFiles?.[i],name=reviewTitle(title,filename);
     return <li key={i}><strong>{name}</strong>{filename&&filename!==name&&<div>{filename}</div>}</li>;
    })}</ol>
    {(!user||canAdminOperation(user,'resumable.groups.decide'))&&<div className="review-actions">
     <button type="button" className="review-primary" disabled={busy||!!failure.error} onClick={event=>{trigger.current=event.currentTarget;setChoice({id:book.id,decision:'approve'});}}>Approve audiobook</button>
     <button type="button" className="review-danger" disabled={busy||!!failure.error} onClick={event=>{trigger.current=event.currentTarget;setChoice({id:book.id,decision:'reject'});}}>Reject audiobook</button>
    </div>}
    {choice?.id===book.id&&<ReviewConfirmation key={choice.decision} decision={choice.decision} kind="audiobook" label={bookTitle(book)} busy={busy} onCancel={cancel} onConfirm={()=>void decide(book,choice.decision)}/>}
</li>;
 return <section className="review-panel" aria-labelledby="pending-books-title">
  <header className="review-section-header"><div><p className="review-eyebrow">Multi-file submissions</p>
   <h3 id="pending-books-title">Whole audiobooks</h3>
   <p>Review all chapters together. The list shows the member’s listening order.</p></div>
   <button type="button" disabled={busy} onClick={()=>{setChoice(null);failure.setError('');setReload(n=>n+1);}}>Refresh audiobooks</button>
  </header>
  <DecisionReceipt result={result} kind="audiobook"/>
  {failure.error&&<p className="review-error" role="alert" tabIndex={-1} ref={failure.focus}>{failure.error}</p>}
  {loadError&&<p className="review-error" role="alert">{loadError}</p>}
  {!page&&!loadError&&<p className="review-empty" role="status">Loading audiobooks…</p>}
  {page&&(page.items.length===0?<div className="review-empty"><strong>No whole audiobooks are waiting for review.</strong><p>Complete chapter submissions will appear here.</p></div>:<>
   <p className="review-count">{page.items.length} pending {page.items.length===1?'audiobook':'audiobooks'}{page.more?' shown · oldest first':''}</p>
{user?<QueueDetail items={page.items} label="Whole audiobooks" describe={bookTitle} render={renderRow}/>:<ul className="review-list">{page.items.map(renderRow)}</ul>}</>)}
 </section>;
}
