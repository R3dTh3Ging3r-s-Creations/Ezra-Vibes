import {canAdminOperation,type Principal} from '../app/local-account-api';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AdminRequestError, adminRequest } from './admin-api';
import { usePlayback } from '../music/PlaybackProvider';
interface Upload { uploadId: string; title: string; filename: string; sizeBytes: number; state: 'pending' | 'approved' | 'rejected'; submittedByProfileId: string | null; validationError: string | null; publishedAt: string | null }
type Decision = 'approve' | 'reject' | 'retry';
const confirmationText:Record<Decision,{title:string;detail:string;confirm:string}> = {
  approve:{title:'Approve and publish',detail:'This approves the upload and attempts to publish its audio to the protected library.',confirm:'Confirm approve and publish'},
  reject:{title:'Reject',detail:'This rejects the upload. It will not be published.',confirm:'Confirm reject'},
  retry:{title:'Retry publication of',detail:'This attempts to publish the previously approved audio to the protected library.',confirm:'Confirm retry publication'},
};
const labels = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' };
export function UploadReviewQueue() {
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  return <ProfileUploadReviewQueue key={profileId} profileId={profileId} />;
}
export function ProfileUploadReviewQueue({profileId,user}:{profileId:string;user?:Principal}) {
  const active=useRef<AbortController|null>(null);
  const [uploads,setUploads] = useState<Upload[] | null>(null);
  const [outcome,setOutcome]=useState('');
  const [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [selection,setSelection]=useState<{upload:Upload;decision:Decision}|null>(null);
  const dialog=useRef<HTMLDialogElement>(null), cancel=useRef<HTMLButtonElement>(null);
  const trigger=useRef<HTMLButtonElement|null>(null), refreshButton=useRef<HTMLButtonElement>(null);
  const [detail,showDetail]=useState<string|null>(null);
  const detailHeading=useRef<HTMLHeadingElement>(null);
  useLayoutEffect(()=>{if(detail)detailHeading.current?.focus({preventScroll:true});},[detail]);
  useEffect(()=>{if(uploads&&detail&&!uploads.slice(0,100).some(row=>row.uploadId===detail)){showDetail(null);refreshButton.current?.focus();}},[uploads,detail]);
  const rowButton=useRef<HTMLButtonElement|null>(null);
  const submitting=useRef(false), focusRefresh=useRef(false);
  useLayoutEffect(()=>{
    if(selection&&!dialog.current?.open){dialog.current?.showModal();cancel.current?.focus();}
    if(!busy&&focusRefresh.current){focusRefresh.current=false;(detailHeading.current??refreshButton.current)?.focus();}
  },[selection,busy]);
  function ask(upload:Upload,decision:Decision,initiator:HTMLButtonElement){
    if(busy||dialog.current?.open)return;
    trigger.current=initiator;setSelection({upload,decision});
  }
  function dismiss(){
    if(submitting.current)return;
    dialog.current?.close();setSelection(null);trigger.current?.focus();
  }
  function confirm(){
    if(!selection||busy||submitting.current||!dialog.current?.open)return;
    submitting.current=true;
    dialog.current.close();setSelection(null);
    focusRefresh.current=true;
    void review(selection.upload.uploadId,selection.decision==='reject'?'reject':'approve')
      .finally(()=>{submitting.current=false;});
  }
  function failed(reason:unknown){
    if(!user&&reason instanceof AdminRequestError&&([401,403].includes(reason.status)||reason.code==='PROFILE_CHANGED'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration:reason.requestGeneration}}));
  }
  async function load(signal?: AbortSignal) {
    const rows = await adminRequest<Upload[]>('/api/admin/uploads', {signal,headers:{'X-Expected-Profile-Id':profileId}});
    if (!signal?.aborted) setUploads(rows);
    return rows;
  }
  useEffect(()=>{
    if(!profileId)return;
    const controller = new AbortController();active.current=controller;setUploads(null);setError('');setBusy(false);
    void load(controller.signal).catch(reason=>{ if (!controller.signal.aborted){failed(reason);setError('The upload queue could not be read. Refresh to try again.');} });
    return ()=>controller.abort();
  },[profileId]);
  async function refresh() {
    const controller=active.current;if(!controller||controller.signal.aborted||!profileId)return;
    setBusy(true);setError('');
    try {await load(controller.signal);} catch(error) {if(!controller.signal.aborted){failed(error);setUploads(null);setError((error as Error).message);}} finally {if(!controller.signal.aborted)setBusy(false);}
  }
  async function review(id: string, action: 'approve' | 'reject') {
    const controller=active.current;if(!controller||controller.signal.aborted||!profileId)return;
    setBusy(true);setError('');
    setOutcome('');
    async function readDecision(){
      const row=(await load(controller!.signal)).find(item=>item.uploadId===id);
      if(!user||controller!.signal.aborted)return;
      if(action==='reject'&&row?.state==='rejected')setOutcome('Rejection recorded.');
      else if(action==='approve'&&row?.state==='approved')setOutcome(row.publishedAt?'Publication confirmed.':'Approval recorded. Publication is pending.');
      else setError('Decision unconfirmed. Check the latest record.');
    }
    try {
      await adminRequest(`/api/admin/uploads/${encodeURIComponent(id)}/${action}`,{method:'POST',signal:controller.signal,headers:{'X-Expected-Profile-Id':profileId}});
      if(!controller.signal.aborted)await readDecision();
    }catch(error){
      if(!controller.signal.aborted){
        failed(error);setUploads(null);
        const denied=error instanceof AdminRequestError&&([401,403].includes(error.status)||error.code==='PROFILE_CHANGED');
        if(denied)setError('Your administrator access changed. Check your account.');
        else if(user)await readDecision().catch(()=>{if(!controller.signal.aborted)setError('Decision unconfirmed. Retry the queue read.');});
        else setError((error as Error).message);
      }
    } finally {if(!controller.signal.aborted)setBusy(false);}
  }
  return <section aria-labelledby="upload-review-title">
    <h2 id="upload-review-title">Upload review</h2>
    <p>Inspect quarantined submissions and their publication history.</p>
    <button ref={refreshButton} disabled={busy} onClick={()=>void refresh()}>Refresh uploads</button>
    {outcome&&<p role="status">{outcome}</p>}{error && <p role="alert">{error}</p>}
    {!uploads && !error && <p role="status">Loading upload queue…</p>}
    {uploads?.length === 0 && <p>No uploads to review.</p>}
    {user&&uploads&&uploads.length>100&&<p>Showing the latest 100 uploads.</p>}
    <div className={user?'library-split':''} data-detail={Boolean(detail)}>{user&&<div className="library-list">{uploads?.slice(0,100).map(row=><button key={row.uploadId} aria-expanded={detail===row.uploadId} onClick={event=>{rowButton.current=event.currentTarget;showDetail(row.uploadId);}}><strong>{row.title||row.filename}</strong><small>{row.filename} · {row.submittedByProfileId?.slice(0,8)??'Deleted profile'}</small><small>{row.publishedAt?'Published':row.state==='approved'?'Approved, awaiting publication':labels[row.state]} · {row.uploadId.slice(0,8)}</small></button>)}</div>}
    <div className="admin-grid">{uploads?.filter(row=>!user||row.uploadId===detail).map(upload=><article className="admin-card" key={upload.uploadId}>
      {user&&<button onClick={()=>{showDetail(null);requestAnimationFrame(()=>rowButton.current?.focus());}}>Back to submissions</button>}
      <h3 ref={user?detailHeading:undefined} tabIndex={user?-1:undefined}>{upload.title}</h3><p>{upload.filename} · {Math.ceil(upload.sizeBytes / 1024)} KB</p>
      <p className="status-badge">{upload.publishedAt?'Published':user&&upload.state==='approved'?'Approved, awaiting publication':labels[upload.state]}</p>
      {user&&<p>Reference {upload.uploadId}{upload.publishedAt&&<> · Published {new Date(upload.publishedAt).toLocaleString()}</>}</p>}
      <p>{upload.submittedByProfileId ? `Submitted by profile ${upload.submittedByProfileId}` : 'Submitter profile deleted'}</p>
      {upload.validationError && <p>Audio validation failed. This upload cannot be approved.</p>}
      {upload.state === 'pending' && <div className="admin-actions">
        {(!user||canAdminOperation(user,'uploads.approve')&&!upload.validationError)&&<button disabled={busy || !!upload.validationError} aria-label={`Approve ${upload.title}`} aria-haspopup="dialog" onClick={event=>ask(upload,'approve',event.currentTarget)}>{user?'Approve and publish':'Approve'}</button>}
        {(!user||canAdminOperation(user,'uploads.reject'))&&<button disabled={busy} aria-label={`Reject ${upload.title}`} aria-haspopup="dialog" onClick={event=>ask(upload,'reject',event.currentTarget)}>Reject</button>}
      </div>}
      {upload.state === 'approved' && !upload.publishedAt && <div><p>Approved; publication is pending. Check the saved receipt after publication.</p>{(!user||canAdminOperation(user,'uploads.approve'))&&<button disabled={busy} aria-label={`Retry publication of ${upload.title}`} aria-haspopup="dialog" onClick={event=>ask(upload,'retry',event.currentTarget)}>Retry publication</button>}</div>}
    </article>)}</div></div>
    <dialog ref={dialog} aria-labelledby="legacy-upload-confirm-title" aria-describedby="legacy-upload-confirm-details"
      onCancel={event=>{event.preventDefault();dismiss();}}>
      {selection&&<>
        <h2 id="legacy-upload-confirm-title">{confirmationText[selection.decision].title} {selection.upload.title}?</h2>
        <p id="legacy-upload-confirm-details">{confirmationText[selection.decision].detail}</p>
        <p>{selection.upload.filename} · {selection.upload.submittedByProfileId??'Deleted profile'} · {selection.upload.uploadId.slice(0,8)}</p>
        <div className="admin-actions">
          <button ref={cancel} type="button" onClick={dismiss}>Cancel</button>
          <button type="button" onClick={confirm}>{confirmationText[selection.decision].confirm}</button>
        </div>
      </>}
    </dialog>
    <p className="admin-note">Refresh to see review changes.</p>
  </section>;
}
