import {useId,useLayoutEffect,useRef,useState} from 'react';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
import {audiobookRequest,AudiobookHttpError} from './audiobook-api';

type Candidate={recordingId:string;title:string;narrator?:string;publisher?:string;language?:string;runtimeSeconds?:number;exact?:true};
type Decision='exact-ready'|'needs-review'|'no-match';
type Preview={decision:Decision;reason?:string;candidates:Candidate[]};

const explanations:Record<string,string>={
 'title-author-suggestions':'These recordings match the title and author. Check the narrator and length before choosing an edition.',
 'no-explicit-local-id':'The book has no verified audiobook identifier.',
 'no-exact-recording':'No recording matched this book’s verified audiobook identifiers.',
 'invalid-local':'The local recording evidence could not be verified.',
 'invalid-evidence':'The recording results could not be verified.',
 'stale-evidence':'The available recording evidence is out of date.',
 'incomplete-evidence':'Not all recording results were available.',
 'duplicate-result':'A recording was returned more than once.',
 'multiple-recordings':'More than one recording matched an audiobook identifier.',
 'identifier-conflict':'The audiobook identifiers disagree.',
 'metadata-conflict':'The matched recording disagrees with known book details.',
};
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&value.length<=max*2&&
 Array.from(value).length<=max&&!!value.trim()&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
function readPreview(value:Preview):Preview{
 if(!value||value.reason!==undefined&&(typeof value.reason!=='string'||value.reason.length>64)||!['exact-ready','needs-review','no-match'].includes(value.decision)||!Array.isArray(value.candidates)||value.candidates.length>6)throw Error('Invalid match preview');
 const ids=new Set<string>();
 let count=0;
 for(const row of value.candidates){
  if(!row||!text(row.recordingId,128)||ids.has(row.recordingId)||!text(row.title,256)||
    [row.narrator,row.publisher,row.language].some(field=>field!==undefined&&!text(field,256))||
    (row.runtimeSeconds!==undefined&&(!Number.isSafeInteger(row.runtimeSeconds)||row.runtimeSeconds<=0))||
    (row.exact!==undefined&&row.exact!==true))throw Error('Invalid recording preview');
  ids.add(row.recordingId);
  if(row.exact)count++;
 }
 if(value.decision==='exact-ready'&&count!==1)throw Error('Missing exact recording');
 return value;
}
function duration(seconds:number):string{
 const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60),remainder=seconds%60;
 return [hours?hours+' hr':'',minutes?minutes+' min':'',remainder?remainder+' sec':''].filter(Boolean).join(' ');
}

export function MatchAudiobookPreview({bookId,profileId,onClose}:{bookId:string;profileId:string;onClose:()=>void}){
 const titleId=useId(),dialog=useRef<HTMLDialogElement>(null),heading=useRef<HTMLHeadingElement>(null);
 const [state,setState]=useState<{status:'loading'|'unavailable'|'failed'}|{status:'ready';preview:Preview}>({status:'loading'});
 useLayoutEffect(()=>{
  const node=dialog.current,controller=new AbortController();
  const generation=captureMemberRequestGeneration();
  const current=()=>!controller.signal.aborted&&captureMemberRequestGeneration()===generation;
  node?.showModal();heading.current?.focus();
  void audiobookRequest<Preview>('/api/admin/audiobooks/'+encodeURIComponent(bookId)+'/match-preview',{
   signal:controller.signal,headers:{'X-Expected-Profile-Id':profileId},
  }).then(value=>{
   if(current())setState({status:'ready',preview:readPreview(value)});
  }).catch(reason=>{
   if(current())setState({status:reason instanceof AudiobookHttpError&&reason.status===404?'unavailable':'failed'});
  });
  return()=>{controller.abort();node?.close();};
 },[bookId,profileId]);
 const preview=state.status==='ready'?state.preview:null;
 const status=preview?.decision==='exact-ready'?'Exact recording identified':preview?.decision==='needs-review'?'Needs review':'No exact match';
 const explanation=preview?.decision==='exact-ready'?'One recording matched a verified audiobook identifier and did not conflict with known book details.':
  preview?.reason&&Object.hasOwn(explanations,preview.reason)?explanations[preview.reason]:
  preview?.decision==='needs-review'?'The results did not identify one recording with enough confidence.':'No recording could be verified from the available results.';
 return <dialog className="book-credit-editor book-match-preview" ref={dialog} aria-labelledby={titleId} onCancel={event=>{event.preventDefault();onClose();}}>
  <h2 ref={heading} tabIndex={-1} id={titleId}>Match audiobook</h2>
  <p>Preview only. No book details will be changed.</p>
  {state.status==='loading'&&<p role="status">Checking for matching recordings...</p>}
  {state.status==='unavailable'&&<p role="status">Matching is unavailable for this recording.</p>}
  {state.status==='failed'&&<p role="alert">The match preview could not load. No changes were made.</p>}
  {preview&&<>
   <div role="status"><strong>{status}</strong><p>{explanation}</p></div>
   {preview.candidates.length>0&&<ol aria-label="Recording candidates">
    {preview.candidates.map(candidate=><li key={candidate.recordingId}>
     <h3>{candidate.title}</h3>
     {preview.decision==='exact-ready'&&candidate.exact&&<p className="book-match-exact">Exact identifier match</p>}
     {(candidate.narrator||candidate.publisher||candidate.language||candidate.runtimeSeconds)&&<dl>
      {candidate.narrator&&<div><dt>Narrator</dt><dd>{candidate.narrator}</dd></div>}
      {candidate.publisher&&<div><dt>Publisher</dt><dd>{candidate.publisher}</dd></div>}
      {candidate.language&&<div><dt>Language</dt><dd>{candidate.language}</dd></div>}
      {candidate.runtimeSeconds&&<div><dt>Runtime</dt><dd>{duration(candidate.runtimeSeconds)}</dd></div>}
     </dl>}
    </li>)}
   </ol>}
  </>}
  <div className="book-credit-editor-actions"><button type="button" onClick={onClose}>Close preview</button></div>
 </dialog>;
}
