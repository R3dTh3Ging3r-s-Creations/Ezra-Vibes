import {useEffect,useRef,useState} from 'react';
import {loadAdminDiscoveryRequests,type AdminDiscoveryRequest,type Page} from '../discovery/suggestion-api';

export function AdminDiscoveryRequests({profile,local=false}:{profile:string;local?:boolean}){
 const [page,setPage]=useState<Page<AdminDiscoveryRequest>|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [cursor,setCursor]=useState<string|undefined>(),[history,setHistory]=useState<Array<string|undefined>>([]);
 const active=useRef<AbortController|null>(null);
 useEffect(()=>()=>active.current?.abort(),[]);
 async function load(after?:string,back:Array<string|undefined>=[]){
  if(active.current)return;
  const controller=new AbortController();active.current=controller;setBusy(true);setError('');
  try{const result=await loadAdminDiscoveryRequests(profile,after,controller.signal);if(!controller.signal.aborted){setPage(result);setCursor(after);setHistory(back);}}
  catch(e){if(!controller.signal.aborted)setError((e as Error).message);}
  finally{if(active.current===controller)active.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 return <section aria-label={local?'Private listener requests':'Private member requests'}><h3>{local?'Private listener requests':'Private member requests'}</h3>
  <p>{local?'Only the owner can read these submissions. Create a separate catalog entry to share an idea.':'Member-submitted ideas are separate from the curated catalog and do not add content.'}</p>
  <button aria-disabled={busy} onClick={()=>void load()}>{page?'Refresh member requests':'Load member requests'}</button>
  <p role="status">{busy?'Loading member requests…':!error&&page?(page.items.length?`Showing ${page.items.length} member request${page.items.length===1?'':'s'} on this page.`:'No member requests on this page.'):''}</p>{error&&<p role="alert">{error}</p>}
  {page&&page.items.length>0&&<ul>{page.items.map(item=><li key={item.requesterProfileId+'.'+item.id}><strong>{item.title}</strong> · {item.kind} · {item.category}<p>Requested by {item.requesterName}</p>{item.notes&&<p>{item.notes}</p>}</li>)}</ul>}
  {page&&<nav aria-label="Member request pages"><button disabled={busy||!history.length} onClick={()=>void load(history.at(-1),history.slice(0,-1))}>Previous requests</button>{' '}<button disabled={busy||!page.nextCursor} onClick={()=>void load(page.nextCursor??undefined,[...history,cursor])}>Next requests</button></nav>}
 </section>;
}
