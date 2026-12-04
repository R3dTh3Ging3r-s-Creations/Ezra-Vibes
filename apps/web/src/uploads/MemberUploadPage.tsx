import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useRetainedUploadProfileId} from '../app/MemberRoute';
import {hashResumableUpload} from './resumable-upload-hash';
import {uploadResumableFile,type UploadCheckpoint} from './resumable-upload-client';
import {clearUploadCheckpoint,readUploadCheckpoint,saveUploadCheckpoint} from './upload-checkpoint';
import {BookUploadForm} from './BookUploadForm';
import {readBookUpload} from './book-upload';
import {audioFileAccept,formatUploadBytes,selectionError} from './upload-selection';
import './member-upload.css';

export function MemberUploadPage(){
 const profileId=useRetainedUploadProfileId();
 return profileId?<UploadForm key={profileId} profileId={profileId}/>:null;
}

function UploadForm({profileId}:{profileId:string}){
 const [bookMode,setBookMode]=useState(()=>!!readBookUpload(profileId));
 const [bookBusy,setBookBusy]=useState(false);
 const [bookCheckpoint,setBookCheckpoint]=useState(bookMode);
 const [checkpoint,setCheckpoint]=useState<UploadCheckpoint|null>(()=>readCheckpoint(profileId));
 const [kind,setKind]=useState<'track'|'audiobook'>(()=>readCheckpoint(profileId)?.kind??'track');
 const [file,setFile]=useState<File|null>(null);
 const [backup,setBackup]=useState(false);
 const [work,setWork]=useState<{phase:'hashing'|'uploading'|'submitting';bytes:number;total:number}|null>(null);
 const [submitted,setSubmitted]=useState<{name:string;size:number}|null>(null);
 const [message,setMessage]=useState('');
 const [error,setError]=useState('');
 const operation=useRef<AbortController|null>(null);
 const form=useRef<HTMLFormElement|null>(null);
 useEffect(()=>()=>{const controller=operation.current;operation.current=null;controller?.abort();},[]);
 const busy=work!==null;
 const problem=file?selectionError(file):null;

 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();
  if(bookMode||!file||problem||!backup||operation.current)return;
  if(checkpoint&&(checkpoint.name!==file.name||checkpoint.size!==file.size)){
   setError('Reselect the original file to resume, or clear this checkpoint.');return;
  }
  const controller=new AbortController();
  const signal=controller.signal;
  operation.current=controller;setError('');setMessage('');setWork({phase:'hashing',bytes:0,total:file.size});
  const isCurrent=()=>operation.current===controller;
  try{
   const contentHash=await hashResumableUpload(file,{signal,onProgress:({hashedBytes,totalBytes})=>{
    if(isCurrent())setWork({phase:'hashing',bytes:hashedBytes,total:totalBytes});
   }});
   if(checkpoint&&checkpoint.contentHash!==contentHash){
    setError('Reselect the original file to resume, or clear this checkpoint.');return;
   }
   const receipt=await uploadResumableFile({enabled:true,profileId,kind,file,contentHash,backupConfirmed:backup,
    checkpoint:checkpoint??undefined,signal,saveCheckpoint:next=>{
     signal.throwIfAborted();
     saveUploadCheckpoint(profileId,next,sessionStorage);
     if(isCurrent())setCheckpoint(next);
    },onProgress:({committedBytes,totalBytes})=>{
     if(isCurrent())setWork({phase:committedBytes===totalBytes?'submitting':'uploading',bytes:committedBytes,total:totalBytes});
    }});
   if(!isCurrent())return;
   setSubmitted({name:file.name,size:file.size});
   setMessage(receipt.status==='pending_review'?'Submitted for review. Your upload is not in the library yet.':'This upload has already been submitted and reviewed.');
   try{clearUploadCheckpoint(profileId,sessionStorage);setCheckpoint(null);}
   catch{setError('The upload was submitted, but this browser could not clear its local checkpoint.');}
   setFile(null);setBackup(false);form.current?.reset();
  }catch{
   if(isCurrent()){
    if(signal.aborted)setMessage('Upload paused. Reselect the original file to continue.');
    else setError('Upload paused. Your selection is still here. Check your connection and retry. If the upload reached the server, it may have saved your progress.');
   }
  }finally{
   if(isCurrent()){operation.current=null;setWork(null);}
  }
 }
 function discard(){
  if(operation.current)return;
  try{
   clearUploadCheckpoint(profileId,sessionStorage);setCheckpoint(null);setError('');setMessage('Checkpoint cleared on this device.');
  }catch{setError('This browser could not clear the local checkpoint.');}
 }

 const formatLocked=busy||bookBusy||!!checkpoint||bookCheckpoint;
 function choosePurpose(next:'track'|'audiobook'|'chapters'){
  if(formatLocked)return;
  setBookMode(next==='chapters');if(next!=='chapters')setKind(next);
 }
 return <section className="member-upload" aria-labelledby="member-upload-title">
  <header className="member-upload-hero">
   <p className="upload-eyebrow">Library contributions</p>
   <h1 id="member-upload-title">Upload audio</h1>
   <p>Send music or an audiobook for private review. Your originals stay on your device, and nothing appears in the library until published.</p>
  </header>
  <article className="member-upload-panel">
   <fieldset className="member-upload-mode" disabled={formatLocked}><legend>What are you adding?</legend>
    <div className="member-upload-formats">
     <label><input type="radio" name="upload-format" aria-labelledby="upload-format-music" aria-describedby="upload-format-music-help" checked={!bookMode&&kind==='track'} onChange={()=>choosePurpose('track')}/>
      <span><strong id="upload-format-music">Music</strong><small id="upload-format-music-help">One audio file</small></span>
     </label>
     <label><input type="radio" name="upload-format" aria-labelledby="upload-format-book" aria-describedby="upload-format-book-help" checked={!bookMode&&kind==='audiobook'} onChange={()=>choosePurpose('audiobook')}/>
      <span><strong id="upload-format-book">Audiobook</strong><small id="upload-format-book-help">One audio file</small></span>
     </label>
     <label><input type="radio" name="upload-format" aria-labelledby="upload-format-chapters" aria-describedby="upload-format-chapters-help" checked={bookMode} onChange={()=>choosePurpose('chapters')}/>
      <span><strong id="upload-format-chapters">Audiobook chapters</strong><small id="upload-format-chapters-help">Two to eight files, submitted together as one audiobook.</small></span>
     </label>
    </div>
   </fieldset>
   <div hidden={!bookMode}><BookUploadForm enabled={bookMode} profile={profileId} onCheckpointChange={setBookCheckpoint} onBusyChange={setBookBusy}/></div>
   <div hidden={bookMode}>
  {checkpoint&&<div className="member-upload-resume">
   <strong>Resume an upload</strong><p>Reselect the original file to resume. This tab remembers your checkpoint across a refresh. Keep it open if you want to resume.</p>
   <button type="button" onClick={discard} disabled={busy}>Clear checkpoint</button>
  </div>}
  <form ref={form} onSubmit={submit} className="member-upload-form">
   <h2>Choose your file</h2>
   <label className="member-upload-picker"><strong>Choose file</strong>
    {!bookMode&&<input type="file" accept={audioFileAccept} disabled={busy} aria-label="Audio file" aria-describedby="upload-file-help"
     onChange={event=>{
      const selected=event.currentTarget.files?.[0];
      if(!selected)return;
      setFile(selected);setError('');setMessage('');setSubmitted(null);setBackup(false);
     }}/>}
    <span id="upload-file-help">Up to 2 GiB. Choosing a file does not start the upload.</span>
   </label>
   {file?<div className="upload-file-card">
     <div className="upload-file-name" aria-live="polite"><span className="upload-file-label">Selected file</span><strong>{file.name}</strong><span>{formatUploadBytes(file.size)} · {problem?'Cannot upload':busy?'In progress':'Ready to upload'}</span></div>
     <button type="button" disabled={busy} onClick={()=>{setFile(null);setBackup(false);setError('');setMessage('');form.current?.reset();}}>Remove file</button>
    </div>:!submitted&&<p className="upload-empty">No file selected. Use the file picker above to get started.</p>}
   {problem&&<p className="upload-alert" role="alert">{problem}</p>}
   <h2>Send for review</h2>
   <label className="member-upload-confirm"><input type="checkbox" checked={backup} disabled={busy}
    onChange={event=>setBackup(event.currentTarget.checked)}/> I kept a backup</label>
   <div className="member-upload-actions">
    <button type="submit" className="upload-primary" disabled={busy||!file||!!problem||!backup}>{checkpoint?'Resume upload':'Start upload'}</button>
    {busy&&<button type="button" onClick={()=>operation.current?.abort()}>Pause upload</button>}
   </div>
   <p className="upload-form-guidance">Your audio stays private until approved and published.</p>
  </form>
  {work&&<div className="upload-progress">
   <label>{work.phase==='hashing'?'Checking selected file':work.phase==='uploading'?'Uploading audio':'Submitting for review'}
    <progress max={work.total||1} value={work.bytes}/></label>
   <span>{formatUploadBytes(work.bytes)} of {formatUploadBytes(work.total)}</span>
  </div>}
  {message&&<div className="upload-notice" role="status">{submitted&&<><strong>Upload receipt</strong><span>{submitted.name} · {formatUploadBytes(submitted.size)}</span></>}<p>{message}</p></div>}
  {error&&<p className="upload-alert" role="alert">{error}</p>}
   </div>
  </article>
 </section>;
}

function readCheckpoint(profileId:string){
 try{return readUploadCheckpoint(profileId,sessionStorage);}catch{return null;}
}
