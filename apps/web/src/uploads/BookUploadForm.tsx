import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {audioFileAccept,formatUploadBytes,selectionError} from './upload-selection';
import {BookUploadMismatch,clearBookUpload,readBookUpload,submitBookUpload} from './book-upload';

export function BookUploadForm({enabled,profile,onCheckpointChange,onBusyChange}:{enabled:boolean;profile:string;onCheckpointChange:(saved:boolean)=>void;onBusyChange:(busy:boolean)=>void}){
 const [saved,setSaved]=useState(()=>readBookUpload(profile));
 const [files,setFiles]=useState<File[]>([]);
 const [backup,setBackup]=useState(false);
 const [work,setWork]=useState<{label:string;done:number;total:number}|null>(null);
 const [receipt,setReceipt]=useState<{count:number;size:number}|null>(null);
 const [message,setMessage]=useState(''),[error,setError]=useState('');
 const [reordered,setReordered]=useState('');
 const active=useRef<AbortController|null>(null),picker=useRef<HTMLInputElement>(null),chapterList=useRef<HTMLOListElement>(null);
 const nextFocus=useRef<{index:number;direction:'up'|'down'}|null>(null);
 useEffect(()=>()=>{const current=active.current;active.current=null;current?.abort();},[]);
 useLayoutEffect(()=>{
  const target=nextFocus.current;nextFocus.current=null;
  if(!target)return;
  const row=chapterList.current?.children.item(target.index);
  const controls=Array.from(row?.querySelectorAll<HTMLButtonElement>('button[data-chapter-move]:not(:disabled)')??[]);
  (controls.find(button=>button.dataset.chapterMove===target.direction)??controls[0])?.focus();
 },[files]);
 const invalid=files.some(file=>selectionError(file)!==null);
 const total=files.reduce((n,file)=>n+file.size,0);
 function move(from:number,to:number,restoreFocus:boolean){
  const file=files[from];
  if(!enabled||!file||!files[to]||work)return;
  if(restoreFocus)nextFocus.current={index:to,direction:to<from?'up':'down'};
  setReordered('Moved '+file.name+' to chapter '+(to+1)+' of '+files.length+'.');
  setFiles(rows=>{const copy=[...rows];[copy[from],copy[to]]=[copy[to]!,copy[from]!];return copy;});
 }
 async function submit(event:FormEvent){
  event.preventDefault();
  if(!enabled||!backup||files.length<2||files.length>8||invalid||active.current)return;
  const controller=new AbortController();active.current=controller;onBusyChange(true);
  setWork({label:'Checking chapters',done:0,total:1});setMessage('');setError('');setReordered('');
  try{
   await submitBookUpload(profile,files,controller.signal,(label,done,total)=>{
    if(active.current===controller)setWork({label,done,total});
   },saved);
   if(active.current===controller){
    setReceipt({count:files.length,size:total});
    setMessage('Audiobook submitted for review. It is not in the library yet.');
    setFiles([]);setBackup(false);if(picker.current)picker.current.value='';
   }
  }catch(reason){
   if(active.current===controller){
    if(controller.signal.aborted)setMessage('Upload paused. Keep this tab to resume.');
    else setError(reason instanceof BookUploadMismatch?'Reselect the original chapters and put them in the saved order.':'Upload could not finish. Check your connection and retry with the original chapters in the same order.');
   }
  }finally{
   if(active.current===controller){
    const next=readBookUpload(profile);setSaved(next);onCheckpointChange(!!next);
    active.current=null;setWork(null);onBusyChange(false);
   }
  }
 }
 return <form className="member-upload-form" onSubmit={submit}>
  <h2>Choose chapter files</h2>
  <p className="upload-form-guidance">Put your chapter files in listening order. They will be sent as one audiobook.</p>
  {saved&&<div className="member-upload-resume"><strong>Resume this audiobook</strong><p>This tab can resume after a refresh. Reselect the original files and match this order:</p>
   <ol>{saved.chapters.map((c,i)=><li key={i}>{c.name}</li>)}</ol>
   <button type="button" disabled={!!work} onClick={()=>{try{clearBookUpload(profile);setSaved(null);onCheckpointChange(false);setError('');setMessage('Checkpoint cleared in this tab.');}catch{setError('Could not clear the checkpoint.');}}}>Clear book checkpoint</button>
  </div>}
  <label className="member-upload-picker"><strong>Choose chapter files</strong>
   {enabled&&<input ref={picker} type="file" multiple accept={audioFileAccept} aria-label="Chapter files" aria-describedby="upload-chapter-help" disabled={!!work}
    onChange={e=>{const selected=Array.from(e.currentTarget.files??[]);if(!selected.length)return;
     setFiles(selected);setReordered('');setError('');setMessage('');setReceipt(null);setBackup(false);}}/>}
   <span id="upload-chapter-help">Choose two to eight files in the picker. They will not upload until you submit.</span>
  </label>
  {files.length>8?<p className="upload-alert" role="alert">Choose no more than eight chapters.</p>:files.length>0?<div className="upload-chapter-list">
   <h2 id="upload-chapter-order">Chapter order</h2><p aria-live="polite"><strong>{files.length} {files.length===1?'chapter':'chapters'} selected</strong> · {formatUploadBytes(total)}</p>
   {files.length===1&&<p>Choose at least two chapters, or switch to an individual upload.</p>}
   <p aria-live="polite" className="chapter-order-announcement">{reordered}</p>
   <ol ref={chapterList} aria-labelledby="upload-chapter-order">{files.map((file,i)=><li className="upload-file-card" key={i}>
    <div className="upload-file-name"><strong>{i+1}. {file.name}</strong><span>{formatUploadBytes(file.size)}</span>
     {selectionError(file)&&<span className="upload-alert" role="alert">{selectionError(file)}</span>}</div>
    <div className="member-upload-actions">
     <button type="button" aria-label={'Move chapter '+(i+1)+' up'} disabled={!!work||i===0} data-chapter-move="up" onClick={event=>move(i,i-1,event.detail===0||event.currentTarget===document.activeElement)}>Up</button>
     <button type="button" aria-label={'Move chapter '+(i+1)+' down'} disabled={!!work||i===files.length-1} data-chapter-move="down" onClick={event=>move(i,i+1,event.detail===0||event.currentTarget===document.activeElement)}>Down</button>
    </div>
   </li>)}</ol>
  </div>:!receipt&&<p className="upload-empty">No chapters selected yet.</p>}
  {files.length>0&&<div><button type="button" disabled={!!work} onClick={()=>{setFiles([]);setBackup(false);setReordered('');setError('');setMessage('');if(picker.current)picker.current.value='';}}>Clear selected chapters</button></div>}
  <h2>Send for review</h2>
  <label className="member-upload-confirm"><input type="checkbox" checked={backup} disabled={!!work} onChange={e=>setBackup(e.currentTarget.checked)}/> I kept backups of these files</label>
  <div className="member-upload-actions"><button type="submit" className="upload-primary" disabled={!!work||files.length<2||files.length>8||invalid||!backup}>{saved?'Resume audiobook':'Upload audiobook'}</button>
   {work&&<button type="button" onClick={()=>active.current?.abort()}>Pause audiobook</button>}
  </div>
  <p className="upload-form-guidance">Your audio stays private until approved and published.</p>
  {work&&<div className="upload-progress"><label>{work.label}<progress max={work.total||1} value={work.label==='Checking chapters'?undefined:work.done}/></label>{work.label!=='Checking chapters'&&<span>{formatUploadBytes(work.done)} of {formatUploadBytes(work.total)}</span>}</div>}
  {message&&<div className="upload-notice" role="status">{receipt&&<><strong>Upload receipt</strong><span>{receipt.count} chapters · {formatUploadBytes(receipt.size)}</span></>}<p>{message}</p></div>}
  {error&&<p className="upload-alert" role="alert">{error}</p>}
 </form>;
}
