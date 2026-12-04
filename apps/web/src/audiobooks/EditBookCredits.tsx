import {useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {audiobookRequest,AudiobookHttpError} from './audiobook-api';

const fields=[['narrator','Narrator'],['publisher','Publisher'],['series','Series'],['seriesPosition','Book number']] as const;
type Field=(typeof fields)[number][0];
export type EditableBookCredits=Partial<Record<Field,string>>;
type Snapshot={revision:string;credits:EditableBookCredits};
type Status='loading'|'ready'|'saving'|'reload'|'unavailable';
function canonicalPosition(raw:string):string|null {
 if(!/^\d+(?:\.\d+)?$/.test(raw))return null;
 const [integer,fraction='']=raw.split('.');
 const whole=integer!.replace(/^0+(?=\d)/,'');
 const decimal=fraction.replace(/0+$/,'');
 if(whole==='0'&&!decimal)return null;
 return whole+(decimal?'.'+decimal:'');
}
function snapshot(value:Snapshot):Snapshot{
 if(!value||typeof value.revision!=='string'||!value.revision||!value.credits||typeof value.credits!=='object')throw Error('Invalid credits response');
 const credits:EditableBookCredits={};
 for(const [field] of fields){
  const text=value.credits[field];
  if(text!==undefined&&typeof text!=='string')throw Error('Invalid credits response');
  if(text?.trim())credits[field]=text.trim();
 }
 if(!credits.series)delete credits.seriesPosition;
 return {revision:value.revision,credits};
}

export function EditBookCredits({bookId,profileId,onClose,onSaved}:{bookId:string;profileId:string;onClose:()=>void;onSaved:(credits:EditableBookCredits)=>void}){
 const dialog=useRef<HTMLDialogElement>(null),active=useRef<AbortController|null>(null),pending=useRef(false);
 const heading=useRef<HTMLHeadingElement>(null),narrator=useRef<HTMLInputElement>(null),reload=useRef<HTMLButtonElement>(null);
 const [status,setStatus]=useState<Status>('loading'),[notice,setNotice]=useState(''),[revision,setRevision]=useState(''),[draft,setDraft]=useState<EditableBookCredits>({});
 const path='/api/admin/audiobooks/'+encodeURIComponent(bookId)+'/credits';
 function load(signal:AbortSignal){
  setStatus('loading');setNotice('');
  void audiobookRequest<Snapshot>(path,{signal,headers:{'X-Expected-Profile-Id':profileId}}).then(value=>{
   if(signal.aborted)return;
   const current=snapshot(value);setRevision(current.revision);setDraft(current.credits);setStatus('ready');
  }).catch(reason=>{
   if(signal.aborted)return;
   const absent=reason instanceof AudiobookHttpError&&reason.status===404;
   setStatus(absent?'unavailable':'reload');
   setNotice(absent?'Credits are unavailable for this recording.':'Could not load the current book credits. Reload them before editing.');
  });
 }
 useLayoutEffect(()=>{
  const scope=new AbortController(),node=dialog.current;active.current=scope;node?.showModal();heading.current?.focus();load(scope.signal);
  return()=>{scope.abort();node?.close();};
 },[bookId,profileId]);
 useLayoutEffect(()=>{if(status==='ready')narrator.current?.focus();else if(status==='reload')reload.current?.focus();else if(status==='unavailable')heading.current?.focus();},[status]);
 const cleaned:EditableBookCredits={};
 const errors:Partial<Record<Field,string>>={};
 for(const [field,label] of fields){
  const value=draft[field]?.trim();
  if(!value)continue;
  if(field==='seriesPosition'){
   const normalized=canonicalPosition(value);
   if(!draft.series?.trim())errors[field]='Add a series or clear Book number.';
   else if(!normalized)errors[field]='Enter a number greater than zero, such as 2 or 2.5.';
   else if(!/^\d{1,4}(?:\.\d{1,3})?$/.test(normalized))errors[field]='Use up to four digits before the decimal and three after it.';
   else cleaned[field]=normalized;
  }else if(Array.from(value).length>256)errors[field]=label+' must be 256 characters or fewer.';
  else if(/[\p{Cc}\p{Cf}]/u.test(value))errors[field]=label+' cannot contain control or invisible formatting characters.';
  else cleaned[field]=value;
 }
 const invalid=Object.keys(errors).length>0;

 async function save(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const signal=active.current?.signal;
  if(!signal||signal.aborted||pending.current||status!=='ready'||invalid)return;
  pending.current=true;setStatus('saving');setNotice('');
  try{
   const saved=snapshot(await audiobookRequest<Snapshot>(path,{method:'PUT',body:JSON.stringify({revision,credits:cleaned}),signal,headers:{'X-Expected-Profile-Id':profileId}}));
   if(!signal.aborted)onSaved(saved.credits);
  }catch(reason){
   if(signal.aborted)return;
   const statusCode=reason instanceof AudiobookHttpError?reason.status:0;
   const absent=statusCode===404;
   setStatus(absent?'unavailable':statusCode===400||statusCode===422?'ready':'reload');
   setNotice(absent?'Credits are unavailable for this recording.':statusCode===409?'Book credits changed. Reload the current values before saving.':statusCode===400||statusCode===422?'These credits could not be accepted. Check the values and try again.':'Save could not be confirmed. Reload the current credits before editing again.');
  }finally{pending.current=false;}
 }
 return <dialog className="book-credit-editor" ref={dialog} aria-labelledby="book-credit-editor-title" onCancel={event=>{event.preventDefault();if(!pending.current)onClose();}}>
  <form onSubmit={event=>void save(event)}>
   <h2 id="book-credit-editor-title" ref={heading} tabIndex={-1}>Edit book credits</h2>
   {status==='loading'&&<p role="status">Loading current book credits...</p>}
   {notice&&<p role="alert">{notice}</p>}
   {(status==='ready'||status==='saving')&&<>
    <p>Only manual overrides appear here. Leave a field blank to use a verified embedded tag when available. Book number requires a series.</p>
    {fields.map(([field,label])=><div className="book-credit-field" key={field}><label>{label}
     <input ref={field==='narrator'?narrator:undefined} inputMode={field==='seriesPosition'?'decimal':undefined} value={draft[field]??''} disabled={status==='saving'} aria-invalid={!!errors[field]||undefined} aria-describedby={errors[field]?'book-credit-error-'+field:undefined} onChange={event=>setDraft({...draft,[field]:event.target.value})}/>
    </label>{errors[field]&&<span id={'book-credit-error-'+field} className="book-credit-field-error">{errors[field]}</span>}
    </div>)}
   </>}
   <div className="book-credit-editor-actions">
    {(status==='ready'||status==='saving')&&<button type="submit" disabled={status==='saving'||invalid}>{status==='saving'?'Saving...':'Save credits'}</button>}
    {status==='reload'&&<button type="button" ref={reload} onClick={()=>{if(active.current&&!active.current.signal.aborted)load(active.current.signal);}}>Reload current credits</button>}
    <button type="button" disabled={status==='saving'} onClick={onClose}>Cancel</button>
   </div>
  </form>
 </dialog>;
}
