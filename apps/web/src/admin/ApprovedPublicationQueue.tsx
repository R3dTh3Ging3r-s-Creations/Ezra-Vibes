import {QueueDetail} from './QueueDetail';
import {canAdminOperation,type Principal} from '../app/local-account-api';
import {adminFetch} from './admin-api';
import {PublicationRequestControls,usePublicationRequests} from './PublicationRequestControls';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

type Kind='track'|'audiobook';
type Item={id:string;title:string}|{id:string;chapterCount:number};
type Page={items:Item[];nextCursor:string|null};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parsePage(value:unknown,kind:Kind):Page{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error();
 const {items,nextCursor}=value as {items?:unknown;nextCursor?:unknown};
 if(!Array.isArray(items)||items.length>20||nextCursor!==null&&(typeof nextCursor!=='string'||!uuid.test(nextCursor)))throw Error();
 return {nextCursor,items:items.map(row=>{
  if(!row||typeof row!=='object'||typeof row.id!=='string'||!uuid.test(row.id))throw Error();
  if(kind==='track'&&typeof row.title==='string')return {id:row.id,title:row.title};
  if(kind==='audiobook'&&Number.isInteger(row.chapterCount)&&row.chapterCount>=2&&row.chapterCount<=8)return {id:row.id,chapterCount:row.chapterCount};
  throw Error();
 })};
}

export function ApprovedPublicationQueue({profile,user}:{profile:string;user?:Principal}){
 return <ProfileApprovedPublicationQueue key={profile} profile={profile} user={user}/>;
}

function ProfileApprovedPublicationQueue({profile,user}:{profile:string;user?:Principal}){
 const [blocked,setBlocked]=useState<'unavailable'|'denied'|null>(null);
 const requestControls=usePublicationRequests(profile,!blocked&&(!user||canAdminOperation(user,'publication.request')),!blocked&&(!user||canAdminOperation(user,'publication.lookup')));
 const requestTrigger=useRef<HTMLButtonElement|null>(null),restoreTrigger=useRef(false);
 useLayoutEffect(()=>{
  if(!restoreTrigger.current||requestControls.selection)return;
  restoreTrigger.current=false;
  const trigger=requestTrigger.current;
  if(trigger?.isConnected&&!trigger.disabled)trigger.focus();
 },[requestControls.selection]);
 const [kind,setKind]=useState<Kind>('track'),[cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]);
 const [shown,setShown]=useState(Boolean(user)),[page,setPage]=useState<Page|null>(null),[error,setError]=useState(false),[reload,setReload]=useState(0);
 useEffect(()=>{
  const abort=new AbortController(),requestGeneration=captureMemberRequestGeneration();
  const query=new URLSearchParams({kind,limit:'20'});if(cursor)query.set('cursor',cursor);
  void (async()=>{
   const response=await adminFetch('/api/admin/uploads/approved-for-publication?'+query,{
    headers:{'X-Expected-Profile-Id':profile},credentials:'same-origin',cache:'no-store',signal:abort.signal,redirect:'error',
   });
   if(abort.signal.aborted)return;
   if(response.status===404){setPage(null);setBlocked('unavailable');setShown(false);return;}
   if(!response.ok){
    const body=await response.json().catch(()=>null) as {code?:string}|null;
    if(abort.signal.aborted)return;
    if(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED'){
     setPage(null);setBlocked('denied');setShown(false);
     if(!user)window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));
     return;
    }
    throw Error();
   }
   const value=parsePage(await response.json(),kind);
   if(!abort.signal.aborted){setPage(value);setBlocked(null);setShown(true);}
  })().catch(()=>{if(!abort.signal.aborted)setError(true);});
  return()=>abort.abort();
 },[profile,kind,cursor,reload]);
 if(!shown){
  if(!user)return null;
  return <section className="review-panel"><h3>Approved for publication</h3>
   <p role="alert">{blocked==='denied'?'Your Vibes owner access changed. Check your account to read this inventory.':'Approved inventory is unavailable on this server.'}</p>
   {blocked==='denied'&&<a href="/account">Check account</a>}{' '}<button type="button" onClick={()=>{setPage(null);setShown(true);setError(false);setReload(n=>n+1);}}>Retry inventory</button></section>;
 }
 function clearPage(){setPage(null);setError(false);}
 function first(){clearPage();setBack([]);setCursor(undefined);setReload(value=>value+1);}
 function switchKind(next:Kind){if(next!==kind){setKind(next);first();}}
 const renderRow=(item:Item)=><li key={item.id} className="review-card">
     <div className="review-card-heading">
      <div>{'title' in item?<h4>{item.title}</h4>:<h4>Audiobook group · {item.chapterCount} chapters</h4>}
       <p>Reference: <code>{item.id}</code></p>
      </div><span className="review-badge">Approved</span>
     </div>
     {requestControls.canCreate&&<button type="button" disabled={requestControls.busy||Boolean(requestControls.selection)} onClick={event=>{requestTrigger.current=event.currentTarget;void requestControls.select(kind,item.id,'title' in item?item.title:'Audiobook group');}}>Request publication</button>}
</li>;
 return <section className="review-panel" aria-labelledby="approved-publications-title">
  <header className="review-section-header"><div>
   <p className="review-eyebrow">Publication inventory</p>
   <h3 id="approved-publications-title">Approved, not published</h3>
   <p>These submissions have been approved for publication but are not in the library. Pending and rejected submissions do not appear here. Publication still requires a separate operator action.</p>
  </div><button type="button" onClick={first}>Refresh approved uploads</button></header>
  <div className="review-actions" aria-label="Approved upload types">
   <button type="button" aria-pressed={kind==='track'} onClick={()=>switchKind('track')}>Music tracks</button>
   <button type="button" aria-pressed={kind==='audiobook'} onClick={()=>switchKind('audiobook')}>Audiobook groups</button>
  </div>
  {requestControls.enabled&&<PublicationRequestControls controls={requestControls} onCancel={()=>{restoreTrigger.current=true;requestControls.cancel();}}/>}
  {error&&<p className="review-error" role="alert">Could not load approved uploads. Refresh to try again.</p>}
  {!page&&!error&&<p className="review-empty" role="status">Loading approved uploads…</p>}
  {page&&<>{page.items.length?(user?<QueueDetail items={page.items} label="Publication inventory" describe={item=>'title' in item?item.title:'Audiobook · '+item.chapterCount+' chapters'} render={renderRow}/>:<ul className="review-list">{page.items.map(renderRow)}</ul>):<p className="review-empty">No approved {kind==='track'?'music tracks':'audiobook groups'} are waiting for publication on this page.</p>}
   {!!(back.length||page.nextCursor)&&<nav className="review-actions" aria-label="Approved upload pages">
    <button type="button" disabled={!back.length} onClick={()=>{clearPage();setCursor(back.at(-1));setBack(value=>value.slice(0,-1));}}>Previous</button>
    <button type="button" disabled={!page.nextCursor} onClick={()=>{if(page.nextCursor){clearPage();setBack(value=>[...value,cursor]);setCursor(page.nextCursor);}}}>Next</button>
   </nav>}
  </>}
 </section>;
}
