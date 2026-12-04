import {useEffect,useRef,useState} from 'react';
import {AdminRequestError,adminRequest} from './admin-api';

type Child={id:string;memberCount:number;requiredBookId:string|null};
type Source={id:string;title:string|null;fileName:string|null;confirmed:boolean};
type Head={revision:string;memberCount:number;children:Child[];nextAfter:string|null};
type SourcePage={revision:string;childId:string;sources:Source[];nextAfter:string|null};
type Book={id:string;title:string};
type Proof={revision:string;ticket:string};
type Selection={revision:string;requestId:string;targetBookId:string;sourceIds:string[]};
type Confirmation=Selection&Proof&{previewDigest:string};
const label=(source:Source)=>[source.title||'Untitled source',source.fileName].filter(Boolean).join(' · ');
const limit=25;

export function OversizedGroupingOperator({reviewId,profileId,onClosed,onCheckQueue,onAccessDenied,onBusy}:{reviewId:string;profileId:string;onClosed:()=>void;onCheckQueue:()=>void;onAccessDenied:()=>void;onBusy:(busy:boolean)=>void}){
 const [head,setHead]=useState<Head>(),[child,setChild]=useState<Child>(),[page,setPage]=useState<SourcePage>();
 const [pageStart,setPageStart]=useState<string>(),[selected,setSelected]=useState<Source[]>([]);
 const [target,setTarget]=useState<Book>(),[search,setSearch]=useState(''),[books,setBooks]=useState<Book[]>();
 const [confirm,setConfirm]=useState<Confirmation>(),[close,setClose]=useState<Proof>();
 const [busy,setBusy]=useState(false),[issue,setIssue]=useState(''),[status,setStatus]=useState(''),[uncertain,setUncertain]=useState<'confirm'|'close'>();
 const active=useRef<AbortController|null>(null);
 useEffect(()=>()=>{active.current?.abort();onBusy(false);},[onBusy]);
 const base='/api/admin/audiobooks/oversized-reviews/'+encodeURIComponent(reviewId);

 function request<T>(signal:AbortSignal,url:string,post=false,input?:object){
  return adminRequest<T>(url,{method:post?'POST':'GET',signal,headers:{'X-Expected-Profile-Id':profileId},...(input?{body:JSON.stringify(input)}:{})});
 }
 async function run(work:(signal:AbortSignal)=>Promise<void>,operation?:'confirm'|'close'){
  if(active.current)return;
  const controller=new AbortController();active.current=controller;setBusy(true);onBusy(true);setIssue('');setStatus('');
  try{await work(controller.signal);}
  catch(error){
   if(controller.signal.aborted)return;
   if(error instanceof AdminRequestError&&(error.status===401||error.status===403||error.code==='PROFILE_CHANGED'||error.code==='UPGRADE_REQUIRED')){onAccessDenied();return;}
   if(operation){
    setUncertain(operation);
    setIssue(operation==='confirm'?'The assignment could not be confirmed. Retry the same selection or reload to check which files were assigned.':'The close could not be confirmed. Check the review queue before trying again.');
   }else if(error instanceof AdminRequestError&&error.status===409){
    setClose(undefined);setConfirm(undefined);setIssue('This review changed or is not ready. Reload the sealed review.');
   }else setIssue('Could not load the review. Try again.');
  }finally{if(active.current===controller&&!controller.signal.aborted){active.current=null;setBusy(false);onBusy(false);}}
 }
 function resetDraft(){setSelected([]);setConfirm(undefined);setClose(undefined);setUncertain(undefined);}
 function loadHead(after?:string){
  void run(async signal=>{
   const query=after&&head?'?'+new URLSearchParams({revision:head.revision,after}):'';
   const result=await request<Head>(signal,base+query);
   if(query&&result.revision!==head?.revision)throw new Error();
   resetDraft();setPage(undefined);setChild(undefined);setTarget(undefined);setBooks(undefined);setHead(result);
  });
 }
 async function readPage(signal:AbortSignal,part:Child,after?:string){
  if(!head)return;
  const query=new URLSearchParams({revision:head.revision,child:part.id});if(after)query.set('after',after);
  const result=await request<SourcePage>(signal,base+'?'+query);
  if(result.revision!==head.revision||result.childId!==part.id)throw new Error();
  setPage(result);setPageStart(after);
 }
 function selectPart(part:Child){
  void run(async signal=>{
   await readPage(signal,part);
   resetDraft();setBooks(undefined);setTarget(undefined);setChild(part);
  });
 }
 function selectSource(source:Source,checked:boolean){
  setConfirm(undefined);
  setSelected(previous=>checked?(previous.length<limit?[...previous,source]:previous):previous.filter(item=>item.id!==source.id));
 }
 function preview(){
  if(!head||!child||!target||!selected.length)return;
  const input:Selection={revision:head.revision,targetBookId:target.id,requestId:crypto.randomUUID(),sourceIds:selected.map(source=>source.id)};
  setConfirm(undefined);
  void run(async signal=>{
   const result=await request<Confirmation&{sources:{sourceId:string}[]}>(signal,base+'/children/'+child.id+'/preview',true,input);
   if(result.revision!==input.revision||result.requestId!==input.requestId||result.targetBookId!==input.targetBookId||
    !/^[0-9a-f]{64}$/.test(result.previewDigest)||!/^\d{1,16}\.[-\w]{43}$/.test(result.ticket)||
    result.sources?.length!==input.sourceIds.length||result.sources.some((row,i)=>row.sourceId!==input.sourceIds[i]))throw new Error();
   setConfirm({...input,ticket:result.ticket,previewDigest:result.previewDigest});setStatus('Selection verified. Nothing has been assigned.');
  });
 }
 function save(){
  if(!child||!confirm)return;
  void run(async signal=>{
   const result=await request<{replayed:boolean}>(signal,base+'/children/'+child.id+'/confirm',true,confirm);
   if(typeof result.replayed!=='boolean')throw new Error();
   resetDraft();
   try{await readPage(signal,child,pageStart);}catch(error){if(signal.aborted)return;if(error instanceof AdminRequestError&&(error.status===401||error.status===403||error.code==='PROFILE_CHANGED')){onAccessDenied();return;}setPage(undefined);setStatus('Assignment saved. Reload before selecting more files.');return;}
   setStatus('Assignment saved. Existing chapters and listening progress were kept.');
  },'confirm');
 }
 function find(){
  if(!child)return;
  setTarget(undefined);setBooks(undefined);setConfirm(undefined);
  void run(async signal=>{
   const query=new URLSearchParams({limit:'20'});if(search.trim())query.set('q',search.trim());
   const result=await request<{items:Book[]}>(signal,'/api/audiobooks?'+query);setBooks(result.items.slice(0,20));
  });
 }
 function previewClose(){
  if(!head)return;
  void run(async signal=>{
   const result=await request<Proof>(signal,base+'/close-preview',true);
   if(result.revision!==head.revision||typeof result.ticket!=='string'||result.ticket.length>768)throw new Error();
   setClose(result);
  });
 }
 return <section aria-label="Large grouping operator">
  <h4>Review this large grouping</h4>
  <p>Choose up to 25 files at a time and append them to an existing book. Nothing moves until you confirm.</p>
  {issue&&<p role="alert">{issue}</p>}{status&&<p role="status">{status}</p>}{busy&&<p role="status">Checking review…</p>}
  <button type="button" disabled={busy||uncertain==='close'} onClick={()=>loadHead()}>{head?'Reload sealed review':'Open sealed review'}</button>
  {uncertain==='close'&&<button type="button" disabled={busy} onClick={onCheckQueue}>Check review queue</button>}
  {uncertain==='confirm'&&<button type="button" disabled={busy} onClick={save}>Retry same assignment</button>}
  {head&&<fieldset disabled={busy||!!uncertain||!!close}><legend>Sealed source groups</legend>
   <p>{head.memberCount} files in this review.</p>
   <ul>{head.children.map((part,i)=><li key={part.id}><button type="button" aria-pressed={child?.id===part.id} onClick={()=>selectPart(part)}>Group {i+1} · {part.memberCount} files</button></li>)}</ul>
   {head.nextAfter&&<button type="button" onClick={()=>loadHead(head.nextAfter!)}>Next groups</button>}
  </fieldset>}
  {child&&page&&<fieldset disabled={busy||!!uncertain||!!close}><legend>Files to append</legend>
   <p>Files are appended in the order you select them.</p>
   <ul>{page.sources.map(source=><li key={source.id}><label><input type="checkbox" checked={selected.some(entry=>entry.id===source.id)}
    disabled={!source.fileName||source.confirmed||selected.length>=limit&&!selected.some(entry=>entry.id===source.id)}
    onChange={event=>selectSource(source,event.target.checked)}/> {label(source)}{source.confirmed?' · Assigned':!source.fileName?' · Unavailable':''}</label></li>)}</ul>
   {pageStart&&<button type="button" onClick={()=>void run(signal=>readPage(signal,child))}>First files</button>}
   {page.nextAfter&&<button type="button" onClick={()=>void run(signal=>readPage(signal,child,page.nextAfter!))}>Next files</button>}
   <p>{selected.length} selected</p>
   <ol aria-label="Selected file order">{selected.map(source=><li key={source.id}>{label(source)} <button type="button" onClick={()=>selectSource(source,false)}>Remove {label(source)}</button></li>)}</ol>
   <label>Find the existing audiobook <input value={search} maxLength={200} onChange={event=>setSearch(event.target.value)}/></label>
   <button type="button" onClick={find}>Find book</button>
   {books&&<ul>{books.filter(book=>!child.requiredBookId||book.id===child.requiredBookId).map(book=><li key={book.id}><button type="button" aria-pressed={target?.id===book.id}
    onClick={()=>{setTarget(book);setConfirm(undefined);}}>{book.title}</button></li>)}</ul>}
   {books&&!books.some(book=>!child.requiredBookId||book.id===child.requiredBookId)&&<p>No matching eligible book in the first 20 results. Refine your search.</p>}
   <button type="button" disabled={!selected.length||!target} onClick={preview}>Review selected files</button>
   {confirm&&target&&<button type="button" onClick={save}>Append to {target.title}</button>}
  </fieldset>}
  {head&&!uncertain&&<fieldset disabled={busy}><legend>Finish the review</legend>
   {!close?<button type="button" disabled={selected.length>0} onClick={previewClose}>Prepare to close review</button>:<>
    <p>Closing verifies every source was assigned. It does not move or append files.</p>
    <button type="button" autoFocus onClick={()=>setClose(undefined)}>Cancel close</button>
    <button type="button" onClick={()=>void run(async signal=>{
     const result=await request<{memberCount:number}>(signal,base+'/close',true,close);
     if(result.memberCount!==head.memberCount)throw new Error();
     onClosed();
    },'close')}>Close verified review</button>
   </>}
  </fieldset>}
 </section>;
}
