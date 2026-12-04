import {canAdminOperation,fenceAdminRequest,type Principal} from '../app/local-account-api';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {useRetainedFilePickerProfileId} from '../app/MemberRoute';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
import {PrivateArtworkPreview} from './PrivateArtworkPreview';
import './artwork-review.css';

type Candidate={id:string;kind:'track'|'audiobook';itemId:string;itemTitle?:string|null;decidedAt?:string|null;sourceType:'lookup'|'generated';provider:string;attribution:string;width:number;height:number;status:'pending'|'approved'|'rejected';revision:number;preparedPreviewAvailable?:boolean};
type Page={items:Candidate[];nextCursor:string|null;previewAvailable:boolean;applyAvailable:boolean;ingestionAvailable:boolean;replacementIntentVersion?:number;replacementIntakeVersion?:number};
const receiptPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class ArtworkDecisionConflict extends Error {}

export function ArtworkReviewQueue(){
 const profile=useRetainedFilePickerProfileId();
 return <ArtworkReviewView profile={profile}/>;
}
export function ArtworkReviewView({user,profile}:{user?:Principal;profile?:string|null}){
 const can=(op:string)=>!user||canAdminOperation(user,op);
 // The local view remounts on owner, context revision or capability changes.
 // Its AbortController scopes every read independently of the legacy player.
 const requestIdentityGeneration=()=>user?0:captureMemberRequestGeneration();
 const [detail,setDetail]=useState<string|null>(null);
 const candidateHeading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{if(detail)candidateHeading.current?.focus();},[detail]);
 const [loaded,setLoaded]=useState<{page:Page;profile:string}|null>(null),[cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]),[refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const page=loaded?.profile===profile?loaded?.page:null;
 const setPage=(value:Page|null)=>setLoaded(value&&profile?{page:value,profile}:null);
 const [status,setStatus]=useState<Candidate['status']|''>('');
 const [fulfillment,setFulfillment]=useState<{id:string;revision:number;profile:string;receipt:string;file:File|null}|null>(null);
 // Clear the file and receipt, not just the rendered row, before a new
 // profile can paint. A former profile returning cannot recover either.
 useLayoutEffect(()=>{setFulfillment(null);},[profile]);
 const generation=useRef(0),controller=useRef<AbortController|null>(null);
 const resultsHeading=useRef<HTMLHeadingElement>(null),focusResults=useRef(false);
 useEffect(()=>{if(page&&focusResults.current){focusResults.current=false;resultsHeading.current?.focus();}},[page]);
 async function request(path:string,init:RequestInit={},signal?:AbortSignal){
  const requestGeneration=requestIdentityGeneration();
  if(!profile)throw Error('Administrator access is unavailable.');const headers=new Headers(init.headers);headers.set('X-Expected-Profile-Id',profile);if(init.body&&!headers.has('Content-Type'))headers.set('Content-Type','application/json');
  if(user)fenceAdminRequest(headers,init.method);
  const response=await fetch(path,{...init,credentials:'same-origin',cache:'no-store',headers,signal});if(signal?.aborted)throw new DOMException('Request superseded','AbortError');
  if(!response.ok){const body=await response.json().catch(()=>null) as {error?:string;code?:string}|null;if(signal?.aborted)throw new DOMException('Request superseded','AbortError');if(!user&&(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));if(response.status===409&&body?.code!=='PROFILE_CHANGED'&&init.method)throw new ArtworkDecisionConflict();throw Error(body?.error??'Artwork review is unavailable.');}return response.status===204?undefined:response.json();
 }
 useEffect(()=>{if(!profile)return;const active=new AbortController(),current=++generation.current;controller.current=active;setPage(null);setError('');setBusy(false);const q=new URLSearchParams({limit:'20'});if(cursor)q.set('cursor',cursor);if(status)q.set('status',status);void request(`/api/admin/artwork/candidates?${q}`,{},active.signal).then((value:Page)=>{if(!active.signal.aborted&&current===generation.current)setPage(value);}).catch(reason=>{if(!active.signal.aborted&&current===generation.current)setError((reason as Error).message);});return()=>{active.abort();generation.current++;};},[profile,cursor,refresh,status]);
 function returnToFirstPage(){
  setDetail(null);setPage(null);focusResults.current=true;setCursor(undefined);setBack([]);setRefresh(v=>v+1);
 }
 async function change(item:Candidate,action:'rejected'|'remove'|'request-another'){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy||(action==='request-another'&&
    (page?.replacementIntentVersion!==1||item.status!=='rejected')))return;
  const identityGeneration=requestIdentityGeneration();
  setBusy(true);setError('');setMessage('');
  if(user&&action==='remove'&&!window.confirm('Remove the review record for '+(item.itemTitle||'missing item')+' · '+item.kind+' · '+item.provider+' · '+item.attribution+' · '+item.id+'? The library cover is retained.')){setBusy(false);return;}
  const suffix=action==='rejected'?'/decision':action==='request-another'?'/request-another':'';
  try{
   const result=await request(`/api/admin/artwork/candidates/${item.id}${suffix}`,{
    method:action==='remove'?'DELETE':'POST',
    body:JSON.stringify(action==='rejected'?{revision:item.revision,status:action}:{revision:item.revision}),
   },active.signal);
   if(active.signal.aborted||current!==generation.current)return;
   if(action==='request-another'&&result?.status!=='recorded')throw Error('Replacement request could not be verified.');
   if(action==='request-another'&&page?.replacementIntakeVersion===1&&profile){
    if(requestIdentityGeneration()!==identityGeneration)return;
    if(!receiptPattern.test(result?.receiptId??''))throw Error('Replacement request could not be verified.');
    setFulfillment({id:item.id,revision:item.revision,profile,receipt:result.receiptId,file:null});
    setMessage('Replacement request recorded. No new artwork was generated or published.');
    return;
   }
   setMessage(action==='rejected'?'Candidate rejected. Existing artwork is unchanged.':
    action==='request-another'?'Replacement request recorded. No new artwork was generated or published.':'Reviewed record removed.');
   returnToFirstPage();
  }catch(reason){
   if(!active.signal.aborted&&current===generation.current){
    if(reason instanceof ArtworkDecisionConflict){setMessage('Candidate changed. Review the latest information before trying again. Nothing was changed by this request.');returnToFirstPage();}
    else setError((reason as Error).message);
   }
  }finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function uploadReplacement(item:Candidate){
  const active=controller.current,current=generation.current;
  if(!active||active.signal.aborted||busy||page?.replacementIntakeVersion!==1||item.status!=='rejected'||
     !fulfillment?.file||fulfillment.id!==item.id||fulfillment.revision!==item.revision||fulfillment.profile!==profile)return;
  const identityGeneration=requestIdentityGeneration();
  setBusy(true);setError('');setMessage('');
  try{
   const result=await request(`/api/admin/artwork/candidates/${item.id}/local-replacement`,{
    method:'PUT',headers:{'Content-Type':'image/png','X-Replacement-Receipt':fulfillment.receipt,'X-Candidate-Revision':String(item.revision)},
    body:fulfillment.file,redirect:'error',
   },active.signal);
   if(active.signal.aborted||current!==generation.current)return;
   if(requestIdentityGeneration()!==identityGeneration)return;
   if(result?.status!=='prepared')throw Error('The replacement preview could not be confirmed. Retry with the same PNG.');
   setFulfillment(null);setStatus('pending');
   setMessage('Replacement image is ready for private review. Library artwork is unchanged.');
   returnToFirstPage();
  }catch(reason){
   if(!active.signal.aborted&&current===generation.current){
    if(reason instanceof ArtworkDecisionConflict){setFulfillment(null);setMessage('The replacement request is no longer available for this candidate. Review the latest queue.');returnToFirstPage();}
    else if(user){setFulfillment(null);setMessage('Preparation unconfirmed. Check the pending queue before preparing another replacement.');returnToFirstPage();}else setError((reason as Error).message);
   }
  }finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 return <section><h2>Artwork review</h2><p>Artwork lookup and generation are not available yet. This queue records review decisions separately from your library; an approval does not publish or replace artwork.</p>{page&&(page.previewAvailable===true?<p>{page.items.some(item=>item.preparedPreviewAvailable===true)&&page.replacementIntentVersion===1?'Open a prepared preview or verify an exact local PNG.':'Verify an exact local PNG to open a private preview.'} Approval and publication are unavailable.</p>:<p>Image previews are not available. Approval and publication are unavailable.</p>)}
  <label>Review status <select value={status} disabled={busy} onChange={event=>{
   const next=event.currentTarget.value;
   if(next===status||(next!==''&&next!=='pending'&&next!=='approved'&&next!=='rejected'))return;
   controller.current?.abort();setDetail(null);setFulfillment(null);focusResults.current=false;setPage(null);setError('');setMessage('');setCursor(undefined);setBack([]);setStatus(next);
  }}><option value="">All statuses</option><option value="pending">Needs review</option><option value="approved">Approved</option><option value="rejected">Rejected</option></select></label>
  {error&&<p role="alert">{error} <button onClick={()=>setRefresh(v=>v+1)}>Refresh review</button></p>}{message&&<p role="status">{message}</p>}{!page&&!error&&<p role="status">Loading artwork review…</p>}
  <section aria-labelledby="artwork-results" aria-busy={!page&&!error}>
   <h3 id="artwork-results" ref={resultsHeading} tabIndex={-1}>Artwork candidates</h3>
   {page&&<>
    {!page.items.length?<p>{status?'No artwork candidates with this status.':'No artwork candidates yet.'}</p>:
     <ul className="catalog-cards">{page.items.filter(item=>!user||!detail||item.id===detail).map(item=>{
      const description='artwork-candidate-context-'+item.id,title='artwork-candidate-title-'+item.id;
      const type=item.kind==='track'?'Music':'Audiobook',context=`${title} ${description}`;
      const displayTitle=item.itemTitle??(item.itemTitle===null?'Library item no longer found':`${type} artwork`);
      const staged=can('artwork.prepare')&&page.replacementIntakeVersion===1&&item.status==='rejected'&&fulfillment?.profile===profile&&fulfillment?.id===item.id&&fulfillment?.revision===item.revision?fulfillment:null;
      return <li key={item.id}>
       {user&&detail&&<button onClick={()=>{setDetail(null);setFulfillment(null);requestAnimationFrame(()=>document.getElementById('view-art-'+item.id)?.focus());}}>Back to artwork candidates</button>}
       <h4 id={title} ref={detail===item.id?candidateHeading:undefined} tabIndex={-1}>{displayTitle}</h4>
       <p id={description}>{type} · {item.sourceType==='generated'?'Generated':'Lookup'} · {item.provider} · {item.width} × {item.height}</p>
       <p>Attribution: {item.attribution}</p>
       <p>{item.status==='pending'?'Needs review':item.status==='approved'?'Approved record':'Rejected'}</p>
       {item.decidedAt&&<p>Decision recorded <time dateTime={item.decidedAt}>{new Date(item.decidedAt).toLocaleString()}</time>.</p>}
       {user&&!detail?<button id={'view-art-'+item.id} onClick={()=>setDetail(item.id)}>Review artwork for {displayTitle}</button>:<>
       {can('artwork.preview')&&item.status==='pending'&&page.previewAvailable===true&&profile&&item.itemTitle!==null&&<PrivateArtworkPreview key={`${profile}:${item.id}:${item.revision}`} candidateId={item.id} revision={item.revision} profileId={profile} title={displayTitle} prepared={page.replacementIntentVersion===1&&item.preparedPreviewAvailable===true}/>}
       {item.status==='pending'?<div>
        <button aria-describedby={context} disabled>Approve artwork</button>{' '}
        {can('artwork.reject')&&<button aria-describedby={context} disabled={busy} onClick={()=>void change(item,'rejected')}>Reject artwork</button>}
       </div>:<div>{can('artwork.replacement')&&item.status==='rejected'&&item.itemTitle!==null&&page.replacementIntentVersion===1&&<button
        aria-describedby={context} disabled={busy} onClick={()=>void change(item,'request-another')}>Request another artwork</button>}{' '}
        {staged&&<div>
         <label htmlFor={'replacement-'+item.id}>Choose replacement PNG</label>
         <p>Choose an image you already have. It will stay in private review and will not replace library artwork.</p>
         <input id={'replacement-'+item.id} type="file" accept="image/png,.png" disabled={busy} onChange={event=>{
          const input=event.currentTarget,file=input.files?.[0];
          const valid=!!file&&(file.type==='image/png'||(!file.type&&/\.png$/i.test(file.name)))&&file.size>=24&&file.size<=2*1024*1024;
          if(file&&!valid){input.value='';setError('Choose a PNG image no larger than 2 MiB.');}
          else setError('');
          setFulfillment({...staged,file:valid?file:null});
         }}/>
         <button disabled={busy||!staged.file} onClick={()=>void uploadReplacement(item)}>Prepare replacement for private review</button>
        </div>}
        {can('artwork.remove')&&<button aria-describedby={context} disabled={busy} onClick={()=>void change(item,'remove')}>Remove reviewed record</button>}</div>}
      </>}</li>;
     })}</ul>}
    {!detail&&<nav aria-label="Artwork review pages">
     <button disabled={busy||!back.length} onClick={()=>{focusResults.current=true;setCursor(back.at(-1));setBack(v=>v.slice(0,-1));}}>Previous</button>{' '}
     <button disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){focusResults.current=true;setBack(v=>[...v,cursor]);setCursor(page.nextCursor);}}}>Next</button>
    </nav>}
   </>}
  </section>
 </section>;
}
