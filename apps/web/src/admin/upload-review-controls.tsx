import {useEffect,useId,useRef,useState} from 'react';

export type Decision='approve'|'reject';

export function reviewTitle(title:string,filename?:string){
 return title.trim()&&!/^untitled(?: audio)?$/i.test(title.trim())?title.trim():filename||title||'Audio upload';
}

export function useReviewReceipt(profile:string,subqueue:'files'|'books'){
 const key='ezra-audio:review-outcome:v1:'+profile+':'+subqueue;
 const [receipt,setReceipt]=useState<{decision:Decision;label?:string}|null>(()=>{
  try{const decision=sessionStorage.getItem(key);return decision==='approve'||decision==='reject'?{decision}:null;}
  catch{return null;}
 });
 const focus=useRef<HTMLDivElement>(null);
 const shouldFocus=useRef(false);
 useEffect(()=>{if(shouldFocus.current&&receipt){shouldFocus.current=false;focus.current?.focus();}},[receipt]);
 function acknowledge(decision:Decision,label:string){
  // Persist the outcome only, not an upload name, account identity, or digest.
  try{sessionStorage.setItem(key,decision);}catch{/* In-memory confirmation still works. */}
  shouldFocus.current=true;setReceipt({decision,label});
 }
 function dismiss(){
  try{sessionStorage.removeItem(key);}catch{/* In-memory dismissal still works. */}
  setReceipt(null);
 }
 return {receipt,focus,acknowledge,dismiss};
}

export function DecisionReceipt({result,kind}:{result:ReturnType<typeof useReviewReceipt>;kind:'upload'|'audiobook'}){
 if(!result.receipt)return null;
 const {decision,label}=result.receipt;
 const title=kind==='upload'?'Upload':'Audiobook';
 return <div className="review-receipt" role="status" tabIndex={-1} ref={result.focus}>
  <div><small>Last confirmed in this tab</small><strong>{title} {decision==='approve'?'approved for later publication':'rejected'}</strong>
   {label&&<p>{label}</p>}
   <p>{decision==='approve'?'Removed from the pending queue. Nothing has been published.':kind==='audiobook'?'Removed from the pending queue. Private staging is retained.':'Removed from the pending queue and its server staging was cleared.'}</p></div>
  <button type="button" onClick={result.dismiss} aria-label={'Dismiss '+kind+' confirmation'}>Dismiss</button>
 </div>;
}

export function ReviewConfirmation({decision,kind,label,busy,onCancel,onConfirm}:{
 decision:Decision;kind:'upload'|'audiobook';label:string;busy:boolean;onCancel:()=>void;onConfirm:()=>void;
}){
 const heading=useRef<HTMLHeadingElement>(null),id=useId();
 useEffect(()=>heading.current?.focus(),[]);
 const action=decision==='approve'?'Approve':'Reject';
 return <div className="review-confirm" role="group" aria-labelledby={id} onKeyDown={event=>{if(event.key==='Escape'&&!busy){event.preventDefault();onCancel();}}}>
  <h4 id={id} ref={heading} tabIndex={-1}>{action} {label}?</h4>
  <p>{decision==='approve'?'This records approval only. Publication is a separate step.':kind==='audiobook'?'This rejects the entire audiobook, keeps private staging, and removes it from pending review.':'This removes the upload from pending review and clears its staged server files.'}</p>
  <div className="review-actions">
   <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
   <button type="button" disabled={busy} className={decision==='reject'?'review-danger':'review-primary'} onClick={onConfirm}>{busy?'Saving decision…':'Confirm '+action.toLowerCase()}</button>
  </div>
 </div>;
}

export function useReviewFailure(){
 const focus=useRef<HTMLParagraphElement>(null);
 const [error,setError]=useState('');
 useEffect(()=>{if(error)focus.current?.focus();},[error]);
 return {error,setError,focus};
}
