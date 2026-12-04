import {ScanTimeline} from './ScanTimeline';
import {AdminRequestError} from './admin-api';
import {useEffect,useRef,useState} from 'react';
import {readManagedLibraryStatus,type ManagedLibraryStatus as Snapshot} from './managed-library-api';
export function ManagedLibraryStatus({profileId,supported,local=false}:{profileId:string;supported:boolean;local?:boolean}){
 const [snapshot,setSnapshot]=useState<Snapshot|null>(null),[loading,setLoading]=useState(supported),[failed,setFailed]=useState(false);
 const [polling,setPolling]=useState<'live'|'paused'|'stopped'>('live'),[retrySeconds,setRetrySeconds]=useState<number|null>(null);
 const [root,setRoot]=useState('');
 const manualRefresh=useRef<(()=>void)|null>(null);
 useEffect(()=>{
  let active:AbortController|null=null,timer:number|undefined,disposed=false,stopped=false,retryDelay=5000;
  const visible=()=>document.visibilityState==='visible';
  const cancel=()=>{window.clearTimeout(timer);timer=undefined;active?.abort();active=null;};
  const refresh=()=>{
   if(disposed||!supported||stopped||!visible()||active)return;
   window.clearTimeout(timer);timer=undefined;
   const controller=new AbortController();active=controller;setLoading(true);setRetrySeconds(null);setPolling('live');
   let delay=5000;
   void readManagedLibraryStatus(profileId,controller.signal,local?32:2).then(value=>{
    if(disposed||controller.signal.aborted||active!==controller)return;
    setSnapshot(value);setFailed(false);retryDelay=5000;
   }).catch(reason=>{
    if(disposed||controller.signal.aborted||active!==controller)return;
    setFailed(true);
    if(reason instanceof AdminRequestError&&([401,403].includes(reason.status)||reason.code==='PROFILE_CHANGED')){
     stopped=true;setSnapshot(null);setPolling('stopped');
    }else{delay=retryDelay;retryDelay=Math.min(retryDelay*2,30000);setRetrySeconds(delay/1000);}
   }).finally(()=>{
    if(disposed||controller.signal.aborted||active!==controller)return;
    active=null;setLoading(false);
    if(!stopped&&visible())timer=window.setTimeout(refresh,delay);
   });
  };
  const visibilityChanged=()=>{
   if(!visible()){cancel();setLoading(false);setRetrySeconds(null);if(!stopped)setPolling('paused');}
   else if(!stopped)refresh();
  };
  manualRefresh.current=()=>{if(active||!visible())return;stopped=false;retryDelay=5000;refresh();};
  setSnapshot(null);setFailed(false);setRetrySeconds(null);setLoading(false);setPolling(visible()?'live':'paused');
  if(supported){document.addEventListener('visibilitychange',visibilityChanged);refresh();}
  return()=>{disposed=true;cancel();manualRefresh.current=null;document.removeEventListener('visibilitychange',visibilityChanged);};
 },[profileId,supported,local]);
 return <section aria-labelledby="managed-library-title" style={{overflowWrap:'anywhere'}}>
  <h2 id="managed-library-title">Library status</h2>
  <h3>Externally managed scans</h3>
  <p>Library scans run under the server operator. This page reads saved progress and cannot start or change a scan.</p>
  {!supported?<><p role="status">This server does not support managed library status.</p><p>Reload this page after the server is updated to check support again.</p><button type="button" onClick={()=>window.location.reload()}>Check server support</button></>:<>
   <button type="button" aria-disabled={loading} onClick={()=>manualRefresh.current?.()}>{snapshot?'Refresh scan status':'Retry scan status'}</button>
   <p>{polling==='stopped'?'Automatic updates stopped. Retry to check access again.':polling==='paused'?'Automatic updates paused while this page is hidden.':retrySeconds!==null?'Automatic updates will retry after a temporary read failure.':'Updates automatically every 5 seconds while this page is visible.'}</p>
   <p role={local?undefined:"status"} aria-hidden={!loading} style={{visibility:loading?'visible':'hidden'}}>{snapshot?'Refreshing saved scan status…':'Reading saved scan status…'}</p>
   {failed&&<p role="alert">Saved scan status could not be read. {snapshot?'These are the last known results and may be stale.':'Retry to check status.'} {retrySeconds!==null?`Automatic retry in ${retrySeconds} seconds.`:polling==='stopped'?'Automatic updates stopped until you retry.':''}</p>}
   {snapshot&&<>
    <p>Last checked: <time dateTime={snapshot.observedAt}>{new Date(snapshot.observedAt).toLocaleString()}</time>{failed?' · Last known status':''}</p>
    {local&&<label>Library <select value={root} onChange={event=>setRoot(event.target.value)}><option value="">All libraries</option>{snapshot.roots.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
    <p>Configured libraries: {snapshot.roots.map(root=>root.label).join(', ')}</p>
    {!snapshot.items.some(item=>!root||item.rootId===root)&&<p>No saved scans are visible for this administrator in the configured libraries.</p>}
    {snapshot.atLimit&&<p>Showing the latest 100 saved scans.</p>}
    {local?<ScanTimeline snapshot={snapshot} root={root}/>:snapshot.items.filter(item=>!root||item.rootId===root).map(item=><article className="admin-card" key={item.id}>
     <h4>{snapshot.roots.find(root=>root.id===item.rootId)?.label}</h4>
     <p>{item.status==='completed'?'Completed':item.status==='interrupted'?'Interrupted':item.lease==='expired'?'Worker lease expired. Completion is not confirmed.':'Running under the server operator'}</p>
     {item.status==='completed'?<p>Catalog changes committed. {item.verifiedFiles===null?'The saved receipt has no verified file count.':`${item.verifiedFiles.toLocaleString()} verified files in the completion receipt.`}</p>:<>
      <p>{item.verifiedFiles===null?'Unknown number of':item.verifiedFiles.toLocaleString()} verified files in this scan generation</p>
      <p>{item.stagedRows.toLocaleString()} staged records across saved generations · {(item.stagedBytes/(1024*1024)).toLocaleString(undefined,{maximumFractionDigits:1})} MB staged</p>
      <p>Staged work is not a completed catalog update. Progress has no estimated finish time.</p>
     </>}
     <p>Saved update: <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time></p>
     <details><summary>Scan reference</summary><p>{item.id} · Generation {item.epoch}</p></details>
    </article>)}
   </>}
  </>}
 </section>;
}
