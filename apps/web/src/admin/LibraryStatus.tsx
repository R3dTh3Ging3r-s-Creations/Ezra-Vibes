import {ManagedLibraryStatus} from './ManagedLibraryStatus';
import {managedAdminMode} from './managed-admin-mode';
import {displayLibrary} from './library-label';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminRequestError, adminRequest } from './admin-api';
import {usePlayback} from '../music/PlaybackProvider';
import {DurableScans,type DurableMode} from './DurableScans';
import {ScanMaintenance} from './ScanMaintenance';
interface Scan { id: string; rootId: string; status: string; error?: string; diagnosticCount?:number; progress?: {phase:'scanning'|'reconciling';entriesSeen:number;audioProcessed:number;rejected:number;skipped?:number;bytesHashed:number;metadataParseAttempts?:number;metadataMemoryHits?:number;metadataPersistentHits?:number;reconciledSources?:number;totalSources?:number}; report?: { scanned: number; rejected: number; skipped?:number; created: number; duplicates: number; missing: number; replaced: number } }
interface Issues {total:number;wmaUnsupportedCount?:number;truncated:boolean;items:Array<{relativePath:string;pathTruncated:boolean;reason:'invalid_audio'|'unsupported_audio'|'unsupported_wma'|'metadata_limit'|'metadata_timeout'}>}
export function LibraryStatus(){
 const {memberAccess}=usePlayback(),session=memberAccess?.session;
 if(managedAdminMode(session))return <ManagedLibraryStatus key={session?.profileId} profileId={session?.profileId??''} supported={session?.administration==='managed-library-read-only'}/>;
 return <LegacyLibraryStatus/>;
}
function LegacyLibraryStatus() {
  const {memberAccess}=usePlayback(),profileId=memberAccess?.session?.profileId??'';
  const [durableMode,setDurableMode]=useState<DurableMode>('checking');
  const onDurableMode=useCallback((mode:DurableMode)=>setDurableMode(mode),[]);
  useEffect(()=>setDurableMode('checking'),[profileId]);
  const [rootId,setRootId] = useState(''), [scanId,setScanId] = useState('');
  const [scan,setScan] = useState<Scan | null>(null), [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [issues,setIssues] = useState<Issues|null>(null);
  const [roots,setRoots]=useState<string[]|null>(null),[recent,setRecent]=useState<Scan[]>([]),[recentStale,setRecentStale]=useState(false);
  const [rootLoad,setRootLoad]=useState<'loading'|'retrying'|'unavailable'|'ready'|'denied'>('loading');
  const rootRequest=useRef<AbortController|null>(null);
  const section=useRef<HTMLElement>(null);
  const focusPicker=useRef(false);
  const retryButton=useRef<HTMLButtonElement>(null);
  const recentRevision=useRef(0);
  const resultHeading=useRef<HTMLHeadingElement>(null);
  const focusResult=useRef(false);
  useEffect(()=>{
    if(scan&&focusResult.current){
      focusResult.current=false;
      resultHeading.current?.focus();
    }
  },[scan]);
  const actions=useRef<AbortController|null>(null);
  useEffect(()=>{const active=new AbortController();actions.current=active;return()=>active.abort();},[profileId]);
  function expireAccess(reason:unknown):boolean{
    if(!(reason instanceof AdminRequestError)||(![401,403].includes(reason.status)&&reason.code!=='PROFILE_CHANGED'))return false;
    rootRequest.current?.abort();focusPicker.current=false;setRootLoad('denied');
    recentRevision.current++;focusResult.current=false;setScan(null);setRecent([]);setRoots(null);setScanId('');setIssues(null);
    setError('Administrator access is unavailable. Reopen Members to verify access.');
    window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration:reason.requestGeneration}}));return true;
  }
  function loadRoots(retry=false){
    if(rootRequest.current)return;
    const controller=new AbortController();rootRequest.current=controller;
    setRoots(null);setRootLoad(retry?'retrying':'loading');
    void adminRequest<{roots:unknown}>('/api/library/roots',{signal:controller.signal,headers:{'X-Expected-Profile-Id':profileId}}).then(value=>{
      if(controller.signal.aborted)return;
      const available=value?.roots;
      if(!Array.isArray(available)||available.length>32||!available.every(root=>typeof root==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(root))||new Set(available).size!==available.length)throw new Error('Invalid library list');
      focusPicker.current=retry&&document.activeElement===retryButton.current;
      setRoots(available);setRootId('');setRootLoad('ready');
    }).catch(reason=>{
      if(!controller.signal.aborted&&!expireAccess(reason))setRootLoad('unavailable');
    }).finally(()=>{if(rootRequest.current===controller)rootRequest.current=null;});
  }
  useEffect(()=>{
    if(profileId)loadRoots();
    return()=>{rootRequest.current?.abort();rootRequest.current=null;focusPicker.current=false;};
  },[profileId]);
  useEffect(()=>{
    if(rootLoad!=='ready'||!focusPicker.current)return;
    const target=section.current?.querySelector<HTMLSelectElement>('select')??section.current?.querySelector<HTMLElement>('[data-empty-libraries]');
    if(target){focusPicker.current=false;target.focus();}
  },[rootLoad,durableMode]);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    const refresh=async()=>{
      const revision=recentRevision.current;
      try{
        const value=await adminRequest<{items:unknown}>('/api/library/scans',{signal:controller.signal});
        if(!controller.signal.aborted&&revision===recentRevision.current&&Array.isArray(value.items)){setRecent(value.items.filter((item:unknown):item is Scan=>!!item&&typeof item==='object'&&typeof (item as Scan).id==='string'&&typeof (item as Scan).rootId==='string'&&typeof (item as Scan).status==='string').slice(0,100));setRecentStale(false);}
      }catch(reason){if(!controller.signal.aborted){if(expireAccess(reason))controller.abort();else setRecentStale(true);}}
      if(!controller.signal.aborted)timer=setTimeout(refresh,15000);
    };
    void refresh();
    return()=>{controller.abort();clearTimeout(timer);};
  },[]);
  async function run(start: boolean, selectedId=scanId, moveFocus=true) {
    const active=actions.current;if(!active||active.signal.aborted)return;
    setError('');setBusy(true);setIssues(null);recentRevision.current++;
    try {
      const value = await adminRequest<Scan>(start ? '/api/library/scans' : `/api/library/scans/${encodeURIComponent(selectedId)}`, {signal:active.signal,headers:{'X-Expected-Profile-Id':profileId},...(start?{method:'POST',body:JSON.stringify({rootId:rootId.trim()})}:{})});
      if(active.signal.aborted)return;
      focusResult.current=moveFocus;setScan(value);setScanId(value.id);
      setRecent(current=>[value,...current.filter(item=>item.id!==value.id)].slice(0,100));
    } catch(error) {if(!active.signal.aborted&&!expireAccess(error)){
      if(moveFocus)setScan(null);
      setError(moveFocus?(error as Error).message:'Could not refresh scan status. The last known result is still shown.');
    }} finally {if(!active.signal.aborted)setBusy(false);}
  }
  async function showIssues(){
    const active=actions.current;if(!scan||!active||active.signal.aborted)return;setError('');setBusy(true);
    try{const result=await adminRequest<Issues>(`/api/library/scans/${encodeURIComponent(scan.id)}/issues`,{signal:active.signal,headers:{'X-Expected-Profile-Id':profileId}});if(!active.signal.aborted)setIssues(result);}
    catch(error){if(!active.signal.aborted&&!expireAccess(error)){setIssues(null);setError((error as Error).message);}}finally{if(!active.signal.aborted)setBusy(false);}
  }
  useEffect(()=>{
    if(!scan || !['queued','running'].includes(scan.status))return;
    const id=scan.id,controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{
      try {
        const value=await adminRequest<Scan>(`/api/library/scans/${encodeURIComponent(id)}`,{signal:controller.signal});
        if(controller.signal.aborted)return;
        setError(current=>current==='Could not refresh scan status. Retrying automatically.'?'':current);
        setScan(current=>current?.id===id?value:current);
        recentRevision.current++;setRecent(current=>current.map(item=>item.id===id?value:item));
        if(['queued','running'].includes(value.status))timer=setTimeout(poll,3000);
      } catch (reason) {
        if(!controller.signal.aborted){
          if(expireAccess(reason))controller.abort();
          else if(reason instanceof AdminRequestError&&reason.status===404){recentRevision.current++;setRecent(current=>current.filter(item=>item.id!==id));setScan(current=>current?.id===id?{...current,status:'unknown',progress:undefined}:current);setError('The server no longer has this scan’s status. Check recent scans before starting another.');}
          else {setError('Could not refresh scan status. Retrying automatically.');timer=setTimeout(poll,5000);}
        }
      }
    };
    timer=setTimeout(poll,1000);
    return ()=>{controller.abort();clearTimeout(timer);};
  },[scan?.id,scan?.status]);
  return <section ref={section} aria-labelledby="library-status-title">
    <h2 id="library-status-title">Library status</h2>
    <p>Choose a library to scan. Scans preserve the catalog and personal references when files move or go missing.</p>
    {profileId&&<ScanMaintenance key={`maintenance:${profileId}`} profileId={profileId} />}
    {rootLoad==='loading'&&<p role="status">Loading libraries…</p>}
    {(rootLoad==='unavailable'||rootLoad==='retrying')&&<div className="admin-card">
      <p role={rootLoad==='retrying'?'status':'alert'}>{rootLoad==='retrying'?'Checking the library list…':'Could not load the library list. Saved scans are checked separately.'}</p>
      <button ref={retryButton} type="button" aria-disabled={rootLoad==='retrying'} onClick={()=>{if(rootLoad==='unavailable')loadRoots(true);}}>Retry library list</button>
    </div>}
    {roots?.length===0&&<p data-empty-libraries tabIndex={-1}>No libraries are configured.</p>}
    {profileId&&<DurableScans key={`durable:${profileId}`} profileId={profileId} roots={roots} onModeChange={onDurableMode} />}
    {durableMode==='disabled'&&!!roots?.length&&<form onSubmit={event=>{event.preventDefault();if(roots.includes(rootId))void run(true);}} className="admin-form">
      <label>Library to scan<select value={rootId} onChange={event=>setRootId(event.target.value)} required><option value="">Choose a library</option>{roots.map(root=><option key={root} value={root}>{displayLibrary(root)}</option>)}</select></label>
      <button disabled={busy || !roots.includes(rootId)}>Start scan</button>
    </form>}
    {durableMode==='disabled'&&rootLoad==='unavailable'&&<details className="admin-card">
      <summary>Enter a known legacy library ID</summary>
      <p>Only use this if the library was already configured.</p>
      <form onSubmit={event=>{event.preventDefault();if(rootId.trim())void run(true);}} className="admin-form">
        <label>Configured root ID<input value={rootId} maxLength={128} onChange={event=>setRootId(event.target.value)} required /></label>
        <button disabled={busy || !rootId.trim()}>Start scan</button>
      </form>
    </details>}
    {recent.length>0&&<section aria-label="Recent scans"><h3>Recent scans</h3><p>{recentStale?'The scan list could not refresh; these are the last known statuses.':'These are the scans remembered by the current server process.'}</p><ul>{recent.map(item=><li key={item.id}>{displayLibrary(item.rootId)} · {item.status} <button disabled={busy} onClick={()=>void run(false,item.id)} aria-label={`View ${displayLibrary(item.rootId)} scan`}>View status</button></li>)}</ul></section>}
    <details className="admin-card">
      <summary>Find a scan by ID</summary>
      <p>Use this only if you have an ID for a scan that is not listed above. Older scan records may be lost when the server restarts.</p>
      <form onSubmit={event=>{event.preventDefault();void run(false,scanId.trim());}} className="admin-form">
        <label>Scan ID<input value={scanId} maxLength={128} onChange={event=>setScanId(event.target.value)} required /></label>
        <button disabled={busy || !scanId.trim()}>Look up scan</button>
      </form>
    </details>
    {error && <p role="alert">{error}</p>}
    {scan && <article className="admin-card"><h3 ref={resultHeading} tabIndex={-1}>Scan of {displayLibrary(scan.rootId)}</h3><p className="status-badge" role="status">{scan.status==='unknown'?'Status unavailable':scan.status}</p><button type="button" aria-disabled={busy} onClick={()=>{if(!busy)void run(false,scan.id,false);}}>Refresh selected scan</button><details><summary>Technical details</summary><p>Scan ID: {scan.id}</p></details>
      {scan.error && <p role="alert">{scan.error}</p>}
      {!!(scan.report?.skipped ?? scan.progress?.skipped) && <p>{(scan.report?.skipped ?? scan.progress?.skipped)?.toLocaleString()} audio files could not be verified. New files are not added until they can be verified. After a completed scan, previously cataloged copies may be marked unavailable; other verified copies may still play.</p>}
      {scan.progress && <><p>{scan.progress.phase==='reconciling'?(scan.status==='failed'?'Catalog update was not confirmed.':scan.status==='completed'?'Catalog update completed.':'Preparing catalog changes — not yet committed.'):(scan.status==='failed'?'Reading and checking files did not finish.':'Reading and checking files…')}</p>
      {scan.progress.phase==='reconciling'&&typeof scan.progress.reconciledSources==='number'&&typeof scan.progress.totalSources==='number'&&<p>{scan.progress.reconciledSources.toLocaleString()} of {scan.progress.totalSources.toLocaleString()} source records prepared</p>}
      <dl className="scan-counts">
        <div><dt>Files and folders checked</dt><dd>{scan.progress.entriesSeen.toLocaleString()}</dd></div>
        <div><dt>Audio files processed</dt><dd>{scan.progress.audioProcessed.toLocaleString()}</dd></div>
        <div><dt>Other or unsupported files</dt><dd>{scan.progress.rejected.toLocaleString()}</dd></div>
        <div><dt>Data read for identification</dt><dd>{(scan.progress.bytesHashed / (1024*1024)).toLocaleString(undefined,{maximumFractionDigits:1})} MB</dd></div>
        {typeof scan.progress.metadataParseAttempts==='number'&&typeof scan.progress.metadataMemoryHits==='number'&&typeof scan.progress.metadataPersistentHits==='number'&&<>
          <div><dt>Metadata parse attempts</dt><dd>{scan.progress.metadataParseAttempts.toLocaleString()}</dd></div>
          <div><dt>Reused within this scan</dt><dd>{scan.progress.metadataMemoryHits.toLocaleString()}</dd></div>
          <div><dt>Reused from persistent cache</dt><dd>{scan.progress.metadataPersistentHits.toLocaleString()}</dd></div>
        </>}
      </dl></>}
      {scan.report && <dl className="scan-counts">{Object.entries(scan.report).filter(([key])=>['scanned','rejected','created','duplicates','missing','replaced'].includes(key)).map(([key,value])=><div key={key}><dt>{key==='missing'?'Previously available items now unavailable':key}</dt><dd>{value}</dd></div>)}</dl>}
      {!!(scan.report?.skipped ?? scan.progress?.skipped) && <button disabled={busy} onClick={()=>void showIssues()}>Show skipped files</button>}
      {!((scan.report?.skipped ?? scan.progress?.skipped)||0)&&!!scan.diagnosticCount&&<button disabled={busy} onClick={()=>void showIssues()}>Show scan diagnostics</button>}
      {issues&&<><p>File diagnostics are held in memory and disappear when the API restarts.</p>{!!issues.wmaUnsupportedCount&&<p>WMA is not supported: {issues.wmaUnsupportedCount.toLocaleString()} skipped. To import them, keep the originals and add converted copies in a supported format.</p>}{issues.truncated&&<p>Not all file diagnostics are shown.</p>}<ul>{issues.items.map((issue,index)=><li key={index} style={{overflowWrap:'anywhere'}}>{issue.relativePath}{issue.pathTruncated?' (path truncated)':''} · {issue.reason==='unsupported_wma'?'WMA format not supported':issue.reason==='invalid_audio'?'Invalid audio metadata':issue.reason==='metadata_limit'?'Metadata exceeds a processing limit; audio has not been verified':issue.reason==='metadata_timeout'?'Metadata check timed out; scan stopped':'Unsupported audio format'}</li>)}</ul></>}
    </article>}
    <p className="admin-note">Legacy scan statuses are held by the running API process and disappear after a restart. Saved resumable scans are shown separately above when enabled.</p>
  </section>;
}
