import {displayLibrary} from './library-label';
import {useEffect,useId,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

type Job={id:string;rootId:string;status:'running'|'interrupted'|'completed';epoch:number;verifiedFiles:number;failureCode:string|null;receipt?:unknown};
type Confirmation={kind:'own';job:Job}|{kind:'blocker';rootId:string;jobId:string;epoch:number};
export type DurableMode='checking'|'enabled'|'disabled'|'unavailable';
class ScanError extends Error {constructor(message:string,readonly status:number,readonly code?:string){super(message);}}
const reason:Record<string,string>={entry_limit:'This library root exceeded the scan entry limit. Folders and skipped files count too. Review the root size before resuming; the catalog has not changed.',capacity:'Scan storage is full. Discard saved work or ask the administrator to review capacity.',worker_lost:'The scan worker stopped before finishing.',cancelled:'The scan stopped before finishing.',source_error:'A library source could not be checked.'};
function completionTime(job:Job):string|undefined {
 const raw=job.receipt;
 if(job.status!=='completed'||!raw||typeof raw!=='object')return;
 const receipt=raw as Record<string,unknown>;
 if(receipt.version===1&&receipt.verdict==='catalog-committed'&&receipt.scanId===job.id&&
    receipt.rootId===job.rootId&&receipt.epoch===job.epoch&&receipt.verifiedFiles===job.verifiedFiles&&
    typeof receipt.completedAt==='string'&&Number.isFinite(Date.parse(receipt.completedAt)))return receipt.completedAt;
}
const issueLabels:Record<string,string>={unsupported_audio:'Unsupported audio format',unsupported_wma:'WMA is not supported',invalid_audio:'Invalid audio metadata',metadata_limit:'Audio metadata exceeds scan limits',metadata_timeout:'Audio metadata check timed out'};
type Issue={relativePath:string;reason:string;pathTruncated:boolean};
type IssuePage={epoch:number;available:boolean;total:number;truncated:boolean;items:Issue[];nextCursor:string|null};
function validIssuePage(value:unknown,epoch:number,offset:number):value is IssuePage {
 if(!value||typeof value!=='object')return false;
 const page=value as Partial<IssuePage>;
 return page.epoch===epoch&&typeof page.available==='boolean'&&typeof page.total==='number'&&Number.isSafeInteger(page.total)&&page.total>=0&&
  typeof page.truncated==='boolean'&&Array.isArray(page.items)&&page.items.length<=10&&offset+page.items.length<=25&&page.total>=offset+page.items.length&&
  page.items.every(item=>!!item&&typeof item.relativePath==='string'&&item.relativePath.length>0&&item.relativePath.length<=1024&&typeof item.reason==='string'&&Object.hasOwn(issueLabels,item.reason)&&typeof item.pathTruncated==='boolean')&&
  (page.nextCursor===null||(page.items.length>0&&page.nextCursor===String(offset+page.items.length)&&offset+page.items.length<25))&&
  (page.available||(!page.total&&!page.items.length&&!page.truncated&&page.nextCursor===null));
}
const issueLoadFailure='Could not load saved issues. Try again.';
function SavedIssues({job,fetchPage}:{job:Job;fetchPage:(path:string,signal:AbortSignal)=>Promise<unknown>}){
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[page,setPage]=useState<IssuePage|null>(null),[error,setError]=useState('');
 const pending=useRef<AbortController|null>(null),panelId=useId();
 const list=useRef<HTMLUListElement>(null),nextFocus=useRef<{trigger:HTMLButtonElement;offset:number}|null>(null);
 useLayoutEffect(()=>{
  const next=nextFocus.current;nextFocus.current=null;
  if(!next)return;
  if(document.activeElement===next.trigger||!next.trigger.isConnected&&document.activeElement===document.body)
   (list.current?.children[next.offset] as HTMLElement|undefined)?.focus();
 },[page]);
 useEffect(()=>()=>{pending.current?.abort();pending.current=null;},[]);
 const label=`saved issues for ${displayLibrary(job.rootId)}, attempt ${job.epoch}`;
 async function load(cursor?:string,trigger?:HTMLButtonElement){
  if(pending.current)return;
  const active=new AbortController();pending.current=active;setBusy(true);setError('');
  const offset=cursor===undefined?0:Number(cursor),params=new URLSearchParams({epoch:String(job.epoch),limit:'10'});
  if(cursor!==undefined)params.set('after',cursor);
  try {
   const result=await fetchPage(`/api/admin/durable-scans/${encodeURIComponent(job.id)}/issues?${params}`,active.signal);
   if(active.signal.aborted||pending.current!==active)return;
   if(!validIssuePage(result,job.epoch,offset))throw Error('Invalid saved issue page');
   if(trigger&&result.items.length&&document.activeElement===trigger)nextFocus.current={trigger,offset};
   setPage({...result,items:offset?[...(page?.items??[]),...result.items]:result.items});
  } catch(cause) {
   if(active.signal.aborted||pending.current!==active)return;
   if(cause instanceof ScanError&&[401,403,404,409].includes(cause.status)){
    setPage(null);setError('This scan attempt or its issue details are no longer available.');
   }else setError(issueLoadFailure);
  } finally {
   if(pending.current===active){pending.current=null;setBusy(false);}
  }
 }
 function toggle(){
  if(open){pending.current?.abort();pending.current=null;setOpen(false);setBusy(false);setPage(null);setError('');}
  else{setOpen(true);void load();}
 }
 return <><button type="button" aria-expanded={open} aria-controls={panelId} onClick={toggle}>{open?'Hide':'Show'} {label}</button>
  {open&&<section id={panelId} aria-label={label[0].toUpperCase()+label.slice(1)} aria-busy={busy}>
   {busy&&<p role="status">Loading saved issues…</p>}
   {error&&<p role="alert">{error}</p>}
   {!page&&!busy&&error===issueLoadFailure&&<button type="button" onClick={()=>void load()}>Retry saved issues</button>}
   {page&&!page.available&&<p>No issue diagnostics were saved for this attempt.</p>}
   {page?.available&&(page.total===0?<p>No issues recorded for this attempt.</p>:<>
    <p>{page.total.toLocaleString()} {page.total===1?'issue':'issues'} found.{job.status==='running'?' Totals reflect saved diagnostics so far.':''}</p>
    {page.truncated&&<p>Only the first 25 paths are retained.</p>}
    <ul ref={list}>{page.items.map((item,index)=><li key={index} tabIndex={-1}><bdi style={{overflowWrap:'anywhere'}}>{item.relativePath}</bdi> · {issueLabels[item.reason]}{item.pathTruncated?' · Path shortened':''}</li>)}</ul>
    {page.nextCursor!==null&&<button type="button" aria-disabled={busy} onClick={event=>void load(page.nextCursor!,event.currentTarget)}>{error===issueLoadFailure?'Retry next saved issues page':'Load more saved issues'}</button>}
   </>)}
  </section>}
 </>;
}
const policyFields=['scanEntries','perJobRows','perJobBytes','sharedJobs','sharedRows','sharedBytes'] as const;
const allowanceFields=['stagedRows','stagedBytes','remainingJobRows','remainingJobBytes'] as const;
type ScanLimits={limits:Record<typeof policyFields[number],number>;ownJob?:Record<typeof allowanceFields[number],number>};
const validNumbers=(value:unknown,keys:readonly string[])=>value!==null&&typeof value==='object'&&keys.every(key=>{
 const n=(value as Record<string,unknown>)[key];return typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
});
function ScanLimitsNotice({fetchPage,job}:{fetchPage:(path:string,signal:AbortSignal)=>Promise<unknown>;job?:Job}){
 const [open,setOpen]=useState(false),[result,setResult]=useState<ScanLimits|null>(null),[error,setError]=useState(false);
 const pending=useRef<AbortController|null>(null),panelId=useId();
 useEffect(()=>()=>{pending.current?.abort();pending.current=null;},[]);
 const label=job?`saved storage for ${displayLibrary(job.rootId)}, attempt ${job.epoch}`:'scan storage limits';
 async function toggle(){
  if(open){pending.current?.abort();pending.current=null;setOpen(false);setResult(null);setError(false);return;}
  const current=new AbortController();pending.current=current;setOpen(true);setError(false);
  try{
   const path='/api/admin/durable-scans/staging-limits'+(job?`?jobId=${encodeURIComponent(job.id)}`:'');
   const response=await fetchPage(path,current.signal) as Partial<ScanLimits>|null;
   if(pending.current!==current||current.signal.aborted)return;
   if(!response||!validNumbers(response.limits,policyFields)||job&&!validNumbers(response.ownJob,allowanceFields))throw Error('Invalid scan limits');
   setResult(response as ScanLimits);
  }catch{if(pending.current===current&&!current.signal.aborted)setError(true);}
 }
 return <><button type="button" aria-expanded={open} aria-controls={panelId} onClick={()=>void toggle()}>{open?'Hide':'Show'} {label}</button>
  {open&&<section id={panelId} aria-label={label}>
   {error?<p role="alert">Could not read the scan storage limits. Close and open this panel to try again.</p>:!result?<p role="status">Reading scan storage limits…</p>:<>
    <dl>
     {job&&result.ownJob?<><dt>Saved observations for this scan, including earlier attempts</dt><dd>{result.ownJob.stagedRows.toLocaleString()} rows · {result.ownJob.stagedBytes.toLocaleString()} bytes</dd>
      <dt>Remaining allowance for this scan</dt><dd>{result.ownJob.remainingJobRows.toLocaleString()} rows · {result.ownJob.remainingJobBytes.toLocaleString()} bytes</dd></>:<>
      <dt>Entry limit per scan (including folders and skipped files)</dt><dd>{result.limits.scanEntries.toLocaleString()}</dd>
      <dt>Storage limit per saved scan</dt><dd>{result.limits.perJobRows.toLocaleString()} rows · {result.limits.perJobBytes.toLocaleString()} bytes</dd>
      <dt>Shared storage limits</dt><dd>{result.limits.sharedJobs.toLocaleString()} jobs · {result.limits.sharedRows.toLocaleString()} rows · {result.limits.sharedBytes.toLocaleString()} bytes</dd></>}
    </dl>
    <p>These are storage limits, not free space. Shared usage is not shown, and a new scan’s size is unknown. Nothing is reserved by this check.</p>
   </>}
  </section>}</>;
}
function ConfirmDiscard({children,busy,awaitingStatus,error,onConfirm,onCancel}:{children:React.ReactNode;busy:boolean;awaitingStatus:boolean;error:string;onConfirm:()=>void;onCancel:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const node=ref.current;node?.showModal();return()=>{if(node?.open)node.close();};},[]);
 return <dialog ref={ref} role="alertdialog" aria-label="Confirm discard" onCancel={event=>{event.preventDefault();if(!busy)onCancel();}}><p>{children}</p>{error&&<p role="alert">{error}</p>}<button autoFocus disabled={busy} onClick={onCancel}>Cancel</button><button disabled={busy||awaitingStatus} onClick={onConfirm}>Discard work</button></dialog>;
}

export function DurableScans({profileId,roots,onModeChange}:{profileId:string;roots:string[]|null;onModeChange:(mode:DurableMode)=>void}){
 const [jobs,setJobs]=useState<Job[]>([]),[rootId,setRootId]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState<Confirmation|null>(null);
 const [mode,setMode]=useState<DurableMode>('checking'),revision=useRef(0),controller=useRef<AbortController|null>(null);
 const [awaitingStatus,setAwaitingStatus]=useState(false);
 const uncertain=useRef(false),acting=useRef(false);
 const changeMode=(value:DurableMode)=>{setMode(value);onModeChange(value);};
 const request=async<T,>(path:string,init:RequestInit={}):Promise<T>=>{
  const requestGeneration=captureMemberRequestGeneration();
  const headers=new Headers(init.headers);headers.set('X-Expected-Profile-Id',profileId);if(init.body!==undefined)headers.set('Content-Type','application/json');
  const response=await fetch(path,{credentials:'same-origin',cache:'no-store',...init,headers});
  if(init.signal?.aborted)throw new DOMException('Request superseded','AbortError');
  if(!response.ok){const body=await response.json().catch(()=>null) as {error?:string;code?:string}|null;
   if(init.signal?.aborted)throw new DOMException('Request superseded','AbortError');
   if(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED')window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}));
   throw new ScanError(body?.error??'Could not check saved scans.',response.status,body?.code);
  }
  return response.status===204?undefined as T:response.json() as Promise<T>;
 };
 useEffect(()=>{
  const active=new AbortController();controller.current=active;let timer:ReturnType<typeof setTimeout>,checked=false;
  const poll=async()=>{
   const current=revision.current;
   try{
    if(!checked){const capabilities=await request<{durableScans:unknown}>('/api/admin/scan-capabilities',{signal:active.signal});
     if(active.signal.aborted)return;if(typeof capabilities.durableScans!=='boolean')throw new Error('Invalid capability response');
     checked=true;if(!capabilities.durableScans){changeMode('disabled');timer=setTimeout(()=>{checked=false;void poll();},30000);return;}
    }
    const data=await request<{items:Job[]}>('/api/admin/durable-scans',{signal:active.signal});
    if(active.signal.aborted)return;if(!Array.isArray(data.items))throw new Error('Invalid scan response');
    if(current===revision.current&&!acting.current){
     if(uncertain.current){
      if(!data.items.every(item=>item&&typeof item.id==='string'&&typeof item.rootId==='string'&&
       ['running','interrupted','completed'].includes(item.status)&&Number.isSafeInteger(item.epoch)&&item.epoch>0&&
       Number.isSafeInteger(item.verifiedFiles)&&item.verifiedFiles>=0))throw Error('Invalid scan response');
      uncertain.current=false;setAwaitingStatus(false);setConfirm(null);
      setNotice('Saved scans refreshed. Review the current status before starting or retrying.');
     }
     setJobs(data.items.slice(0,100));changeMode('enabled');setError('');
    }
   }catch(cause){if(active.signal.aborted)return;
    if(current===revision.current&&!acting.current){changeMode('unavailable');setError('Saved scan status is unavailable. Try again before starting a scan.');}
   }
   if(!active.signal.aborted)timer=setTimeout(poll,10000);
  };
  void poll();return()=>{active.abort();clearTimeout(timer);};
 },[profileId]);
 async function act(path:string,method:'POST'|'DELETE',body?:object){
  const active=controller.current;if(!active||active.signal.aborted||acting.current||uncertain.current||mode!=='enabled')return;
  acting.current=true;revision.current++;setBusy(true);setError('');setNotice('');
  try{
   const result=await request<Job|{discarded:true}|undefined>(path,{method,signal:active.signal,...(body?{body:JSON.stringify(body)}:{})});
   if(active.signal.aborted)return;
   if(result&&'id' in result)setJobs(current=>[result,...current.filter(item=>item.id!==result.id)]);
   else if(confirm)setJobs(current=>current.filter(item=>item.id!==(confirm.kind==='own'?confirm.job.id:confirm.jobId)));
   setConfirm(null);
  }catch(cause){if(!active.signal.aborted){
   const ambiguous=!(cause instanceof ScanError)||cause.status>=500||cause.status===408;
   if(ambiguous){uncertain.current=true;setAwaitingStatus(true);}
   if(confirm?.kind==='blocker'){setConfirm(null);setError(cause instanceof ScanError&&cause.status===409?'The blocked scan changed. Inspect it again before clearing.':'Could not confirm whether the blocked scan was cleared. Inspect it again before trying another action.');}
   else setError(!ambiguous&&cause instanceof ScanError?cause.message:method==='DELETE'?'Could not confirm whether this saved work was discarded. Check saved scans before retrying.':'Could not confirm the scan request. Check saved scans before retrying.');
  }}
  finally{acting.current=false;revision.current++;if(!active.signal.aborted)setBusy(false);}
 }
 function start(event:FormEvent){event.preventDefault();if(roots?.includes(rootId))void act('/api/admin/durable-scans','POST',{rootId});}
 async function inspectBlocker(){
  const active=controller.current,selected=rootId;if(!active||active.signal.aborted||!roots?.includes(selected))return;setBusy(true);setError('');setNotice('');
  try{const result=await request<{jobId:string;epoch:number;clearable:boolean}>('/api/admin/durable-scans/blocker',{method:'POST',signal:active.signal,body:JSON.stringify({rootId:selected})});
   if(active.signal.aborted)return;
   if(typeof result.jobId!=='string'||!Number.isSafeInteger(result.epoch)||result.epoch<1||typeof result.clearable!=='boolean')throw new Error('Invalid scan response');
   if(result.clearable)setConfirm({kind:'blocker',rootId:selected,jobId:result.jobId,epoch:result.epoch});else setNotice('The scan is still active and cannot be cleared.');
  }catch(cause){if(!active.signal.aborted)setError(cause instanceof ScanError&&cause.status===404?'No blocked scan was found for this library.':(cause as Error).message);}
  finally{if(!active.signal.aborted)setBusy(false);}
 }
 if(mode==='disabled')return null;
 if(mode==='checking')return <p role="status">Checking scan options…</p>;
 if(mode==='unavailable')return <p role="alert">{error}</p>;
 const activeJobs=jobs.filter(job=>job.status!=='completed'),completedJobs=jobs.filter(job=>job.status==='completed');
 const renderJob=(job:Job)=>{
  const completedAt=completionTime(job);
  return <li key={job.id}><strong>{displayLibrary(job.rootId)}</strong> · {job.status} · attempt {job.epoch} · {job.verifiedFiles.toLocaleString()} files checked
   {job.failureCode&&<p>{reason[job.failureCode]??'The scan stopped before finishing.'}</p>}
   {job.status==='completed'&&(completedAt?<p><strong>Catalog committed</strong> · <time dateTime={completedAt}>{new Date(completedAt).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})}</time></p>:<p>Completion receipt unavailable.</p>)}
   <ScanLimitsNotice key={`limits:${profileId}:${job.id}:${job.epoch}`} job={job} fetchPage={(path,signal)=>request(path,{signal})} />
   <SavedIssues key={`${profileId}:${job.id}:${job.epoch}`} job={job} fetchPage={(path,signal)=>request(path,{signal})} />
   {job.status==='interrupted'&&<button disabled={busy||awaitingStatus} aria-label={`Resume ${displayLibrary(job.rootId)} scan`} onClick={()=>void act(`/api/admin/durable-scans/${encodeURIComponent(job.id)}/resume`,'POST')}>Resume</button>}
   {job.status!=='running'&&<button disabled={busy||awaitingStatus} aria-label={`Discard ${displayLibrary(job.rootId)} saved scan`} onClick={()=>{setError('');setConfirm({kind:'own',job});}}>Discard saved work</button>}
  </li>;
 };
 return <section aria-label="Resumable scans"><p>A resumed scan rechecks the entire library and may take time. Saved scan work is private to the administrator who started it. Open saved issues to see recorded totals and the retained sample paths.</p>
  <ScanLimitsNotice key={profileId} fetchPage={(path,signal)=>request(path,{signal})} />
  {!!roots?.length&&<form onSubmit={start} className="admin-form"><label>Library to scan<select disabled={busy} value={rootId} onChange={event=>setRootId(event.target.value)} required><option value="">Choose a library</option>{roots.map(root=><option key={root} value={root}>{displayLibrary(root)}</option>)}</select></label><button disabled={busy||awaitingStatus||!roots.includes(rootId)}>Start resumable scan</button></form>}
  {roots?.includes(rootId)&&<button disabled={busy||awaitingStatus} aria-label={`Inspect blocked ${displayLibrary(rootId)} scan`} onClick={()=>void inspectBlocker()}>Inspect blocked scan</button>}
  {notice&&<p role="status">{notice}</p>}
  {error&&!confirm&&<p role="alert">{error}</p>}
  {jobs.length===0?<p>No saved scans for your account.</p>:<>
   <section aria-label="Active and interrupted scans"><h3>Active and interrupted scans</h3>
    {activeJobs.length?<ul>{activeJobs.map(renderJob)}</ul>:<p>No active or interrupted scans.</p>}
   </section>
   <section aria-label="Completed scan history"><h3>Completed scan history</h3>
    {completedJobs.length?<ul>{completedJobs.map(renderJob)}</ul>:<p>No completed scans saved.</p>}
   </section>
  </>}
  {confirm&&<ConfirmDiscard busy={busy} awaitingStatus={awaitingStatus} error={error} onCancel={()=>{setConfirm(null);setError('');}} onConfirm={()=>confirm.kind==='own'?void act(`/api/admin/durable-scans/${encodeURIComponent(confirm.job.id)}`,'DELETE'):void act('/api/admin/durable-scans/clear-blocker','POST',{rootId:confirm.rootId,jobId:confirm.jobId,epoch:confirm.epoch})}>
   {confirm.kind==='own'?`Discard your saved scan work for ${displayLibrary(confirm.job.rootId)}? It cannot be resumed afterward. Media and the catalog are not deleted.`:`This may discard another administrator’s saved scan for ${displayLibrary(confirm.rootId)}; it cannot be resumed afterward. Active scans cannot be cleared. Media and the catalog are not deleted.`}
  </ConfirmDiscard>}
 </section>;
}
