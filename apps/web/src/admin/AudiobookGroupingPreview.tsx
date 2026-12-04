import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {AdminRequestError,adminRequest} from './admin-api';
import type {ReviewSource,RequiredGroupingBook} from './AudiobookAssignment';

type Key={id:string;revision:string};
type Chapter={sourceId:string;title:string};
type Draft=Key&{selected:Record<string,string>;orderMode?:'manual';chapters?:Chapter[];selectionDigest?:string;requiredBook?:RequiredGroupingBook};
const empty=(key:Key):Draft=>({...key,selected:{}});
const matches=(a:Key|null,b:Key)=>a?.id===b.id&&a.revision===b.revision;

export function useAudiobookGroupingPreview(profileId?:string,includePath=false){
 const [draft,setDraft]=useState<Draft|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[stale,setStale]=useState(false);
 const current=useRef<AbortController|null>(null);
 useEffect(()=>()=>current.current?.abort(),[]);
 function cancel(){current.current?.abort();current.current=null;setBusy(false);}
 function clear(){cancel();setDraft(null);setError('');setStale(false);}
 function toggle(key:Key,source:Pick<ReviewSource,'sourceId'|'title'> & {relativePath?:string}){
  cancel();setError('');
  setDraft(old=>{
   const selected={...(matches(old,key)?old!.selected:{})};
   if(Object.hasOwn(selected,source.sourceId))delete selected[source.sourceId];
   else if(Object.keys(selected).length<25)selected[source.sourceId]=includePath&&source.relativePath?source.title+' · '+source.relativePath:source.title;
   return {...key,selected};
  });
 }
 function prepareManual(key:Key,sources:ReviewSource[]){
  if(sources.length<2||sources.length>25||sources.some(source=>!source.eligible)||new Set(sources.map(source=>source.sourceId)).size!==sources.length)return;
  cancel();setError('');
  const titles=new Map<string,number>();for(const source of sources)titles.set(source.title,(titles.get(source.title)??0)+1);
  const selected=Object.fromEntries(sources.map(source=>[source.sourceId,(titles.get(source.title)??0)>1?source.title+' · '+source.relativePath:source.title]));
  setDraft({...key,orderMode:'manual',selected});
 }
 function moveManual(key:Key,id:string,step:-1|1){
  if(!matches(draft,key)||draft?.orderMode!=='manual')return;
  cancel();setError('');
  setDraft(old=>{
   if(!matches(old,key)||old?.orderMode!=='manual')return old;
   const rows=Object.entries(old.selected),i=rows.findIndex(([source])=>source===id),next=i+step;
   if(i<0||!rows[next])return old;
   [rows[i],rows[next]]=[rows[next]!,rows[i]!];
   return {...key,orderMode:'manual',selected:Object.fromEntries(rows)};
  });
 }
 async function preview(event:FormEvent,key:Key,onAccessDenied:()=>void){
  event.preventDefault();if(current.current||!profileId||!matches(draft,key))return;
  const sourceIds=Object.keys(draft!.selected),orderMode=draft!.orderMode;if(!sourceIds.length)return;
  const request=new AbortController();current.current=request;setBusy(true);setError('');
  setDraft(old=>old&&{...old,chapters:undefined,selectionDigest:undefined,requiredBook:undefined});
  try{
   const result=await adminRequest<{reviewId:string;revision:string;sourceCount:number;chapters:Chapter[];selectionDigest?:unknown;requiredBook?:{id?:unknown;title?:unknown}}>(`/api/admin/audiobooks/reviews/${encodeURIComponent(key.id)}/grouping-preview`,{
    method:'POST',signal:request.signal,headers:{'X-Expected-Profile-Id':profileId},body:JSON.stringify({revision:key.revision,sourceIds,...(orderMode?{orderMode}:{})}),
   });
   if(request.signal.aborted)return;
   if(result.reviewId!==key.id||result.revision!==key.revision||result.sourceCount!==sourceIds.length||
    !Array.isArray(result.chapters)||!result.chapters.length||result.chapters.length>1000||
    result.chapters.some(chapter=>!chapter||typeof chapter.title!=='string'||!sourceIds.includes(chapter.sourceId))||
    orderMode==='manual'&&(result.requiredBook!==undefined||result.chapters.length!==sourceIds.length||result.chapters.some((chapter,index)=>chapter.sourceId!==sourceIds[index])))throw Error();
   const requiredBook=result.requiredBook;
   const verifiedBook=requiredBook&&typeof requiredBook.id==='string'&&/^[a-f0-9-]{36}$/.test(requiredBook.id)&&
    typeof requiredBook.title==='string'&&requiredBook.title.length<=1024?{id:requiredBook.id,title:requiredBook.title}:undefined;
   const selectionDigest=(requiredBook===undefined||verifiedBook)&&typeof result.selectionDigest==='string'&&/^[a-f0-9]{64}$/.test(result.selectionDigest)
    &&sourceIds.every(sourceId=>result.chapters.some(chapter=>chapter.sourceId===sourceId))?result.selectionDigest:undefined;
   setDraft(old=>matches(old,key)?{...old!,chapters:result.chapters,selectionDigest,requiredBook:verifiedBook}:null);
  }catch(cause){
   if(request.signal.aborted)return;
   if(cause instanceof AdminRequestError){
    if(cause.status===401||cause.status===403||cause.code==='PROFILE_CHANGED'){clear();onAccessDenied();return;}
    if(cause.code==='STALE_REVIEW'){setDraft(null);setStale(true);setError('The evidence changed. Reload the source preview and make a fresh selection.');return;}
    if(cause.code==='REVIEW_UNSUPPORTED'){setError('The app could not verify that these files belong to this review. No files were assigned.');return;}
    if(cause.code==='SOURCE_UNAVAILABLE'){setError('A selection is no longer eligible, is already assigned, or duplicates a source elsewhere. Change the selection and try again.');return;}
   }
   setError('Could not build the grouping preview. Try again.');
  }finally{
   if(current.current===request){current.current=null;setBusy(false);}
  }
 }
 return {draft,error,busy,stale,includePath,toggle,preview,clear,prepareManual,moveManual};
}

export function AudiobookGroupingPreview({review,controls,onAccessDenied,onReload,locked=false}:{review:Key&{sources:ReviewSource[];manualChapterOrder?:boolean};controls:ReturnType<typeof useAudiobookGroupingPreview>;onAccessDenied:()=>void;onReload:()=>void;locked?:boolean}){
 const draft=matches(controls.draft,review)?controls.draft!:empty(review);
 const count=Object.keys(draft.selected).length;
 const order=Object.entries(draft.selected);
 const nextFocus=useRef<{id:string;direction:'earlier'|'later'}|null>(null),list=useRef<HTMLOListElement>(null);
 const [announcement,setAnnouncement]=useState('');
 useLayoutEffect(()=>{
  const target=nextFocus.current;nextFocus.current=null;
  if(!target)return;
  const row=Array.from(list.current?.children??[]).find(element=>(element as HTMLElement).dataset.source===target.id);
  const controls=Array.from(row?.querySelectorAll<HTMLButtonElement>('button[data-order-move]:not(:disabled)')??[]);
  (controls.find(button=>button.dataset.orderMove===target.direction)??controls[0])?.focus();
 },[draft.selected]);
 function move(id:string,title:string,index:number,step:-1|1){
  nextFocus.current={id,direction:step<0?'earlier':'later'};
  setAnnouncement('Moved '+title+' to chapter '+(index+step+1)+' of '+count+'.');
  controls.moveManual(review,id,step);
 }
 if(controls.stale)return <><p role="alert">{controls.error}</p><button type="button" onClick={onReload}>Reload source preview</button></>;
 if(review.manualChapterOrder)return <form aria-label="Set disc conflict chapter order" onSubmit={event=>void controls.preview(event,review,onAccessDenied)}>
  <fieldset disabled={locked}><legend>Choose the chapter order</legend>
   <p>Folder and tag disc numbers disagree. Put all these files in listening order. This creates a new book only after you review and confirm.</p>
   {!count?<button type="button" onClick={()=>{setAnnouncement('');controls.prepareManual(review,review.sources);}}>Set chapter order</button>:<>
    <ol ref={list}>{order.map(([id,title],index)=><li key={id} data-source={id}>{title}{' '}
      <button type="button" data-order-move="earlier" aria-label={'Move '+title+' earlier'} disabled={index===0} onClick={()=>move(id,title,index,-1)}>Up</button>{' '}
      <button type="button" data-order-move="later" aria-label={'Move '+title+' later'} disabled={index===count-1} onClick={()=>move(id,title,index,1)}>Down</button>
     </li>)}</ol>
    <p aria-live="polite">{announcement}</p>
    <button type="submit" disabled={controls.busy}>{controls.busy?'Checking order…':'Preview chosen order'}</button>{' '}
    <button type="button" onClick={()=>{setAnnouncement('');controls.clear();}}>Clear order</button>
   </>}
  </fieldset>
  {controls.error&&<p role="alert">{controls.error}</p>}
  {draft.chapters&&<><p role="status">Chosen chapter order. Nothing has been assigned.</p><ol>{draft.chapters.map(({sourceId,title})=><li key={sourceId}>{title}</li>)}</ol></>}
 </form>;
 return <form aria-label="Grouping draft preview" onSubmit={event=>void controls.preview(event,review,onAccessDenied)}>
  <fieldset disabled={locked}><legend>Preview selected grouping</legend>
   <p>Choose up to 25 eligible files across these pages to preview their chapter order. Nothing is saved or assigned.</p>
   <p role="status">{count} selected across all pages.</p>
   {review.sources.filter(source=>source.eligible||Object.hasOwn(draft.selected,source.sourceId)).map(source=><label key={source.sourceId} style={{display:'block'}}>
    <input type="checkbox" checked={Object.hasOwn(draft.selected,source.sourceId)} disabled={count>=25&&!Object.hasOwn(draft.selected,source.sourceId)} onChange={()=>controls.toggle(review,source)}/> {source.title}{controls.includePath&&<small>{source.relativePath}</small>}
   </label>)}
   {count>0&&<details><summary>Selected files</summary><ul>{Object.entries(draft.selected).map(([sourceId,title])=><li key={sourceId}>
    {title} <button type="button" onClick={()=>controls.toggle(review,{sourceId,title})}>Remove <span className="sr-only">{title}</span></button>
   </li>)}</ul></details>}
   <button type="submit" disabled={!count||controls.busy}>{controls.busy?'Checking selection…':'Preview chapter order'}</button>
   <button type="button" disabled={!count&&!controls.error} onClick={controls.clear}>Clear selection</button>
  </fieldset>
  {controls.error&&<p role="alert">{controls.error}</p>}
  {draft.chapters&&<><p role="status">{draft.selectionDigest?'Suggested chapter order. Nothing has been assigned.':'Suggested chapter order. Preview only.'}</p><ol>{draft.chapters.map(({sourceId,title},i)=><li key={`${sourceId}:${i}`}>{title}</li>)}</ol></>}
 </form>;
}
