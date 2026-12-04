import {useEffect,useRef,useState} from 'react';
import {profileMusicRequest} from './music-api';
import {usePlayback} from './PlaybackProvider';

type Item={mediaItemId:string;title:string;availability:string};
type Page={items:Item[];nextCursor:string|null};

/** Votes remain private and scoped to the active listener's current station. */
export function StationDownvotes({stationId,refreshToken,onRestored}:{stationId:string;refreshToken:string;onRestored:()=>Promise<void>}){
 const profileId=usePlayback().memberAccess?.session?.profileId??'';
 const [open,setOpen]=useState(false),[cursor,setCursor]=useState<string|null>(null),[history,setHistory]=useState<(string|null)[]>([]);
 const [page,setPage]=useState<Page|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[revision,setRevision]=useState(0);
 const controller=useRef<AbortController|null>(null);
 useEffect(()=>{const next=new AbortController();controller.current=next;return()=>{next.abort();controller.current=null;};},[stationId,profileId]);
 useEffect(()=>{
  if(!open)return;const request=new AbortController();setPage(null);setError('');
  const query=cursor?`?after=${encodeURIComponent(cursor)}`:'';
  void profileMusicRequest<Page>(profileId,`/api/music/stations/${encodeURIComponent(stationId)}/downvotes${query}`,{signal:request.signal},()=>!request.signal.aborted)
   .then(value=>{if(!request.signal.aborted)setPage(value);}).catch(reason=>{if(!request.signal.aborted)setError((reason as Error).message);});
  return()=>request.abort();
 },[stationId,open,cursor,revision,refreshToken,profileId]);
 async function restore(item:Item){
  const current=controller.current;if(!current||current.signal.aborted)return;setBusy(true);setError('');
  try{
   await profileMusicRequest(profileId,`/api/music/stations/${encodeURIComponent(stationId)}/downvotes/remove`,{method:'POST',body:JSON.stringify({trackId:item.mediaItemId}),signal:current.signal},()=>!current.signal.aborted);
   if(current.signal.aborted)return;setCursor(null);setHistory([]);setRevision(value=>value+1);await onRestored();
  }catch(reason){if(!current.signal.aborted)setError((reason as Error).message);}finally{if(!current.signal.aborted)setBusy(false);}
 }
 return <section aria-label="Station thumbs-down songs">
  <button aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'Hide thumbs-down songs':'Review thumbs-down songs'}</button>
  {open&&<div><p>These songs are excluded only from your current station until you undo their thumbs-down.</p>
   {error&&<p role="alert">{error}</p>}{!page&&!error&&<p role="status">Loading songs…</p>}
   {page?.items.length===0&&<p>No thumbs-down songs on this station.</p>}
   {page&&<><ul>{page.items.map(item=><li key={item.mediaItemId}><span>{item.title}{item.availability!=='ready'?' · Unavailable':''}</span>{' '}
    <button disabled={busy} aria-label={`Undo thumbs down for ${item.title}`} onClick={()=>void restore(item)}>Undo thumbs down</button></li>)}</ul>
    <button disabled={busy||!history.length} onClick={()=>{setCursor(history.at(-1)??null);setHistory(items=>items.slice(0,-1));}}>Previous</button>{' '}
    <button disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){setHistory(items=>[...items,cursor]);setCursor(page.nextCursor);}}}>Next</button></>}
  </div>}
 </section>;
}
