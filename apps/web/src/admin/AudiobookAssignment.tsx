import type {Principal} from '../app/local-account-api';
import {adminFetch} from './admin-api';
import {useEffect,useRef,useState} from 'react';
import {usePlayback} from '../music/PlaybackProvider';

export interface ReviewSource {sourceId:string;relativePath:string;pathTruncated:boolean;present:boolean;durationSeconds?:number|null;title:string;album:string|null;artist:string|null;trackNumber:number|null;discNumber:number|null;chapterCount:number|null;chapterMarkersTruncated:boolean;eligible:boolean;assignedBookId:string|null;mappedToBook?:boolean;staleAssignment?:boolean}
export interface AssignmentReview {id:string;revision:string;canAssign:boolean;assignmentUnavailableReason:string|null;sourcesTruncated:boolean;sourceMatchingPartial:boolean;sources:ReviewSource[]}
export interface RequiredGroupingBook {id:string;title:string}
export interface ConfirmedGroupingSelection {digest:string;sourceIds:string[];labels?:Record<string,string>;chapters?:{sourceId:string;title:string}[];requiredBook?:RequiredGroupingBook;orderMode?:'manual'}
interface Book {id:string;title:string;author:string|null}

export function AudiobookAssignment({review,localUser,onRefresh,onComplete,onAccessDenied,confirmation,onSaving,onPartial,displaySourcesOnly=false}:{review:AssignmentReview;localUser?:Principal;onRefresh:()=>void;onComplete:(message:string)=>void;onAccessDenied:()=>void;confirmation?:ConfirmedGroupingSelection;onSaving?:(saving:boolean)=>void;onPartial?:(message:string)=>void;displaySourcesOnly?:boolean}){
 const memberProfile=usePlayback().memberAccess?.session?.profileId;
 const profileId=localUser?.profileId??memberProfile;
 const [confirming,setConfirming]=useState(false);const cancel=useRef<HTMLButtonElement>(null);
 useEffect(()=>{if(confirming)cancel.current?.focus();},[confirming]);
 const [selected,setSelected]=useState<string[]>([]),[target,setTarget]=useState<'new'|'existing'>('new');
 const [title,setTitle]=useState(''),[author,setAuthor]=useState(''),[search,setSearch]=useState(''),[books,setBooks]=useState<Book[]|null>(null),[bookId,setBookId]=useState('');
 const [searchError,setSearchError]=useState(''),[hasMore,setHasMore]=useState(false),[error,setError]=useState(''),[stale,setStale]=useState(false),[busy,setBusy]=useState(false);
 const controller=useRef<AbortController|null>(null);
 const searchController=useRef<AbortController|null>(null);
 useEffect(()=>()=>{controller.current?.abort();searchController.current?.abort();},[]);
 const requiredBook=confirmation?.requiredBook,manual=confirmation?.orderMode==='manual';
 const allowed=!review.sourceMatchingPartial&&(confirmation?manual||review.sourcesTruncated||!!requiredBook:review.canAssign===true&&!review.sourcesTruncated);
 async function findBooks(){
  if(!profileId)return;
  searchController.current?.abort();const request=new AbortController();searchController.current=request;
  setSearchError('');setBooks(null);setBookId('');
  try{const query=new URLSearchParams({limit:'20'});if(search.trim())query.set('q',search.trim());const response=await adminFetch((localUser?'/api/admin/audiobooks/destinations?':'/api/audiobooks?')+query,{credentials:'same-origin',cache:'no-store',signal:request.signal,headers:{'X-Expected-Profile-Id':profileId}});
   if(request.signal.aborted)return;if(response.status===401||response.status===403){onAccessDenied();return;}
   if(response.status===409){const body=await response.json().catch(()=>null) as {code?:string}|null;if(request.signal.aborted)return;if(body?.code==='PROFILE_CHANGED'){onAccessDenied();return;}if(body?.code==='UPGRADE_REQUIRED'){setSearchError('Ezra Audio was updated. Refresh this page, then try again.');return;}}
   if(!response.ok)throw Error();const result=await response.json() as {items:Book[];nextCursor:string|null};if(!request.signal.aborted){setBooks(result.items);setHasMore(!!result.nextCursor);}}
  catch{if(!request.signal.aborted)setSearchError('Books are temporarily unavailable. Try again.');}
 }
 async function submit(confirmed=false){
 setError('');
  const sourceIds=confirmation?.sourceIds??selected;
  if(!sourceIds.length){setError('Select at least one source.');return;}
  if(!requiredBook&&target==='new'&&!title.trim()){setError('Enter a book title.');return;}
  if(!requiredBook&&target==='new'&&/[\u0000-\u001f]/.test(title+author)){setError('Remove control characters from the book title and author.');return;}
  if(!requiredBook&&target==='existing'&&!bookId){setError('Search for and select an existing book.');return;}
  if(!allowed||stale||busy||controller.current||!profileId)return;
  if(localUser&&!confirmed){setConfirming(true);return;}
  setConfirming(false);
  const targetValue=requiredBook?{kind:'existing',bookId:requiredBook.id}:target==='new'?{kind:'new',title:title.trim(),...(author.trim()?{author:author.trim()}:{})}:{kind:'existing',bookId};
  const request=new AbortController();controller.current=request;setBusy(true);onSaving?.(true);
  try{
   const response=await adminFetch(`/api/admin/audiobooks/reviews/${encodeURIComponent(review.id)}/assign`,{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json','X-Expected-Profile-Id':profileId},body:JSON.stringify({revision:review.revision,sourceIds,target:targetValue,...(confirmation?{selectionDigest:confirmation.digest}:{}),...(manual?{orderMode:'manual'}:{})}),signal:request.signal});
   if(request.signal.aborted)return;if(response.status===401||response.status===403){onAccessDenied();return;}
   if(response.status===409||response.status===404){
    const body=await response.json().catch(()=>null) as {code?:string}|null;
    if(request.signal.aborted)return;
    if(body?.code==='PROFILE_CHANGED'){onAccessDenied();return;}if(body?.code==='UPGRADE_REQUIRED'){setStale(true);setError('Ezra Audio was updated. Refresh this page, then try again.');return;}
    setStale(true);setError(body?.code==='REVIEW_BUSY'?'A library scan is running. Wait for it to finish, then refresh details.':'This review changed or can no longer be assigned. Refresh details before trying again.');return;
   }
   if(!response.ok){setStale(true);setError('Assignment unconfirmed. Read the latest details before trying again.');return;}
   const result=await response.json() as {bookId:string;assigned:number;complete:boolean};
   if(localUser&&(!/^[0-9a-f-]{36}$/i.test(result.bookId)||targetValue.kind==='existing'&&result.bookId!==targetValue.bookId||!Number.isSafeInteger(result.assigned)||result.assigned<1||result.assigned>sourceIds.length||typeof result.complete!=='boolean'))throw Error('Unmatched assignment receipt');
   if(request.signal.aborted)return;
   if(result.complete)onComplete(`Assigned ${result.assigned} ${result.assigned===1?'source':'sources'}.`);
   else if(confirmation&&onPartial)onPartial(`Assigned ${result.assigned} ${result.assigned===1?'source':'sources'}. Other sources still need review.`);
   else {setStale(true);setError(`Assigned ${result.assigned} ${result.assigned===1?'source':'sources'}. Refresh details before assigning more.`);}
  }catch{if(!request.signal.aborted){setError('Assignment could not be confirmed. Refresh details before trying again.');setStale(true);}}
  finally{if(controller.current===request)controller.current=null;if(!request.signal.aborted){setBusy(false);onSaving?.(false);}}
 }
 return <>
  {!allowed&&!displaySourcesOnly&&<p>These sources cannot be assigned here. {review.assignmentUnavailableReason==='REVIEW_PARTIAL'?'The complete source set is not available.':review.assignmentUnavailableReason==='NO_ELIGIBLE_SOURCES'?'No eligible sources are available.':'This issue requires a different review workflow.'}</p>}
  <form onSubmit={event=>{event.preventDefault();void submit();}}>
   {!confirmation&&<ul>{review.sources.slice(0,25).map(source=><li key={source.sourceId}>
    {allowed&&<label><input type="checkbox" aria-label={`Select ${source.title||'Untitled audio'}`} checked={selected.includes(source.sourceId)} disabled={!source.eligible||stale||busy} onChange={event=>setSelected(current=>event.target.checked?[...current,source.sourceId]:current.filter(id=>id!==source.sourceId))}/></label>}
    <strong>{source.title||'Untitled audio'}</strong> · {source.present?'Present':'Missing'}{source.assignedBookId?' · Already assigned':source.mappedToBook?' · Already in a book':''}{source.staleAssignment?' · Source changed since assignment':''}<br/>
    <span>{source.relativePath}</span>{localUser&&source.durationSeconds!=null&&<small>{Math.round(source.durationSeconds)} seconds</small>}{source.pathTruncated&&<span> (path is truncated)</span>}
    {(source.album||source.artist)&&<p>{[source.album,source.artist].filter(Boolean).join(' · ')}</p>}
    {(source.discNumber!==null||source.trackNumber!==null)&&<p>{[source.discNumber!==null?`Disc ${source.discNumber}`:'',source.trackNumber!==null?`Track ${source.trackNumber}`:''].filter(Boolean).join(' · ')}</p>}
    {source.chapterCount!==null&&<p>{source.chapterCount} embedded chapters{source.chapterMarkersTruncated?' (markers incomplete)':''}</p>}
    {source.chapterMarkersTruncated&&source.chapterCount===null&&<p>Embedded chapter markers are incomplete.</p>}
   </li>)}</ul>}
   {allowed&&<fieldset disabled={busy||stale||confirming}><legend>{confirmation?'Assign previewed sources':'Assign selected sources'}</legend>
    <p>{manual?'A new book will contain these chapters in the previewed order. No existing books are changed.':<>{confirmation?`Only the ${confirmation.sourceIds.length} previewed files will be assigned.`:'Choose only files that belong together.'} Existing chapters and listening progress will be kept; selected sources are appended.</>}</p>
    {requiredBook?<p>Append to <strong>{requiredBook.title||'Untitled audiobook'}</strong>. Chapters already in this book stay in place.</p>:<>
    {!manual&&<><label><input type="radio" name={`target-${review.id}`} checked={target==='new'} onChange={()=>setTarget('new')}/> New book</label>{' '}
    <label><input type="radio" name={`target-${review.id}`} checked={target==='existing'} onChange={()=>setTarget('existing')}/> Existing book</label></>}
    {target==='new'?<div><label>Book title <input value={title} maxLength={1024} onChange={event=>setTitle(event.target.value)}/></label>{' '}<label>Author (optional) <input value={author} maxLength={1024} onChange={event=>setAuthor(event.target.value)}/></label></div>:<div>
     <label>Find an existing book <input value={search} maxLength={200} onChange={event=>setSearch(event.target.value)}/></label>{' '}<button type="button" onClick={()=>void findBooks()}>Search books</button>
     {searchError&&<p role="alert">{searchError}</p>}{books&&books.length===0&&<p>No books found.</p>}
     {books&&<fieldset><legend>Choose a book</legend>{books.map(book=><div key={book.id}><label><input type="radio" name={`book-${review.id}`} checked={bookId===book.id} onChange={()=>setBookId(book.id)}/>{book.title} · {book.author||'Unknown author'}{localUser&&<> · {book.id.slice(0,8)}</>}</label></div>)}{hasMore&&<p>Showing the first 20 results. Refine the search to find more.</p>}</fieldset>}
    </div>}</>}
    <button type="submit">{manual?'Create book in this order':requiredBook?'Append previewed sources':confirmation?'Assign previewed sources':'Assign selected sources'}</button>
   </fieldset>}
   {confirming&&<div className="library-detail" role="group" aria-label="Confirm chapter assignment" onKeyDown={event=>{if(event.key==='Escape')setConfirming(false);}}>
    <h4>{requiredBook||target==='existing'?'Append chapters':'Create audiobook'}?</h4>
    <p>{requiredBook?requiredBook.title+' · '+requiredBook.id.slice(0,8):target==='new'?title+' · '+(author||'Unknown author'):books?.filter(book=>book.id===bookId).map(book=>book.title+' · '+(book.author||'Unknown author')+' · '+book.id.slice(0,8)).join('')}</p>
    <p>{(confirmation?.sourceIds??selected).length} selected files</p><ol>{confirmation?.chapters?confirmation.chapters.map((chapter,i)=><li key={i}>{chapter.title} · {confirmation.labels?.[chapter.sourceId]??chapter.sourceId}</li>):(confirmation?.sourceIds??selected).map(id=><li key={id}>{confirmation?.labels?.[id]||review.sources.find(source=>source.sourceId===id)?.relativePath||id}</li>)}</ol>
    <button type="button" ref={cancel} onClick={()=>setConfirming(false)}>Back to edit</button><button type="button" onClick={()=>void submit(true)}>Confirm assignment</button>
   </div>}
   {error&&<p role="alert">{error}</p>}
   {stale&&<button type="button" onClick={onRefresh}>Refresh details</button>}
  </form>
 </>;
}
