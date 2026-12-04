import {fenceAdminRequest,localAccounts} from '../app/local-account-api';
import {useEffect,useId,useRef,useState} from 'react';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

const maxBytes=2*1024*1024;
const expired='Your Members session changed. Sign in again before opening a preview.';
const unavailable='This candidate or its source is unavailable. Refresh the review before trying again.';
const invalidPreview='The service could not verify this image. Check that the PNG matches this candidate.';
const temporary='Private preview is temporarily unavailable. Try again or refresh the review.';

async function readPngHeader(blob:Blob):Promise<boolean>{
 if(blob.size<24)return false;
 const header=new DataView(await blob.slice(0,24).arrayBuffer());
 if(header.getUint32(0)!==0x89504e47||header.getUint32(4)!==0x0d0a1a0a||header.getUint32(8)!==13||header.getUint32(12)!==0x49484452)return false;
 const width=header.getUint32(16),height=header.getUint32(20);
 return width>=1&&width<=2048&&height>=1&&height<=2048;
}

async function previewBlob(response:Response,signal:AbortSignal):Promise<Blob>{
 if(response.headers.get('content-type')!=='image/png'||!response.body)throw Error(invalidPreview);
 const reader=response.body.getReader(),chunks:Uint8Array<ArrayBuffer>[]=[];
 let length=0;
 try{
  while(!signal.aborted){
   const {value,done}=await reader.read();if(done)break;
   length+=value.byteLength;if(length>maxBytes)throw Error(invalidPreview);
   chunks.push(new Uint8Array(value));
  }
  if(signal.aborted||length<24)throw Error(invalidPreview);
  const blob=new Blob(chunks,{type:'image/png'});
  if(!await readPngHeader(blob))throw Error(invalidPreview);
  return blob;
 }finally{await reader.cancel().catch(()=>{});}
}

/** Deliberate local-file selection, then a separate explicit PUT. Only bytes
 * read back from the protected server preview ever receive a browser URL.
 * A prepared hint permits GET only; it is not permission or proof. */
// Local account scopes remount the candidate and revoke its object URL.
const previewGeneration=()=>localAccounts?0:captureMemberRequestGeneration();
export function PrivateArtworkPreview({candidateId,revision,profileId,title,prepared=false}:{candidateId:string;revision:number;profileId:string;title:string;prepared?:boolean}){
 const zoom=useRef<HTMLDialogElement>(null), zoomOpener=useRef<HTMLButtonElement>(null);
 const inputId=useId(),descriptionId=useId();
 const [file,setFile]=useState<File|null>(null),[pending,setPending]=useState(false),[failure,setFailure]=useState(''),[preview,setPreview]=useState('');
 const active=useRef<AbortController|null>(null),objectUrl=useRef(''),selection=useRef(0);
 const discard=()=>{if(objectUrl.current)URL.revokeObjectURL(objectUrl.current);objectUrl.current='';};
 useEffect(()=>()=>{++selection.current;active.current?.abort();discard();},[]);

 async function openPreview(reopen:boolean){
  if(active.current||(reopen?!prepared:!file))return;
  discard();setPreview('');setFailure('');setPending(true);
  const controller=new AbortController(),signal=controller.signal,requestGeneration=previewGeneration();
  active.current=controller;
  const path=`/api/admin/artwork/candidates/${candidateId}/revisions/${revision}/preview`;
  const sameRequest=()=>!signal.aborted&&previewGeneration()===requestGeneration;
  const request=async(method:'PUT'|'GET')=>{
   const headers=new Headers({'X-Expected-Profile-Id':profileId});
   fenceAdminRequest(headers,method);
   if(method==='PUT')headers.set('Content-Type','image/png');
   const res=await fetch(path,{method,headers,credentials:'same-origin',cache:'no-store',referrerPolicy:'same-origin',
    redirect:'error',signal,...(method==='PUT'?{body:file}:{})});
   if(!sameRequest())throw Error(expired);
   if(res.ok)return res;
   const body=res.status===409?await res.json().catch(()=>null) as {code?:string}|null:null;
   if(!sameRequest())throw Error(expired);
   if(res.status===401||res.status===403||body?.code==='PROFILE_CHANGED'){
    if(!localAccounts)window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}));
    throw Error(expired);
   }
   if(res.status===404||res.status===409)throw Error(unavailable);
   if(res.status===400||res.status===413||res.status===415)throw Error(invalidPreview);
   throw Error(temporary);
  };
  try{
   if(!reopen&&(await request('PUT')).status!==204)throw Error(invalidPreview);
   const blob=await previewBlob(await request('GET'),signal);
   if(!sameRequest())return;
   const url=URL.createObjectURL(blob);objectUrl.current=url;setPreview(url);
  }catch(reason){
   if(!signal.aborted&&previewGeneration()===requestGeneration){
    const text=reason instanceof Error?reason.message:'';
    setFailure([expired,unavailable,invalidPreview,temporary].includes(text)?text:temporary);
   }
  }finally{
   if(active.current===controller){active.current=null;if(!signal.aborted)setPending(false);}
  }
 }

 return <section className="artwork-private-preview" aria-label={`Private preview for ${title}`} aria-busy={pending}>
  {prepared?<button type="button" disabled={pending} onClick={()=>void openPreview(true)}>Open private preview</button>:<>
  <label htmlFor={inputId}>Choose candidate PNG</label>
  <p id={descriptionId}>Choose the exact PNG for this candidate, up to 2 MiB. It stays in private review and does not replace library artwork.</p>
  <input type="file" accept="image/png,.png" id={inputId} aria-describedby={descriptionId} disabled={pending} onChange={event=>{
   const input=event.currentTarget,selected=input.files?.[0],generation=++selection.current;
   discard();setPreview('');setFailure('');setFile(null);
   if(!selected)return;
   const invalid=()=>{input.value='';setFailure('Choose a PNG image no larger than 2 MiB.');};
   if(selected.size<24||selected.size>maxBytes){invalid();return;}
   if(selected.type==='image/png'){setFile(selected);return;}
   if(selected.type!==''||!/\.png$/i.test(selected.name)){invalid();return;}
   // Native pickers may omit the MIME type. Check only the local header; the
   // unchanged explicit server verification still decides whether to preview.
   void readPngHeader(selected).catch(()=>false).then(valid=>{
    if(generation!==selection.current)return;
    if(valid)setFile(selected);else invalid();
   });
  }}/>
  <button type="button" disabled={!file||pending} onClick={()=>void openPreview(false)}>Verify and preview</button></>}
  {pending&&<p role="status">Verifying private preview…</p>}
  {failure&&<p role="alert">{failure}</p>}
  {preview&&<figure><img src={preview} alt={`Verified candidate artwork for ${title}`} onError={()=>{
   discard();setPreview('');setFailure(invalidPreview);
  }}/><figcaption role="status">Verified private preview. Library artwork is unchanged.</figcaption><button ref={zoomOpener} onClick={()=>zoom.current?.showModal()}>Enlarge verified image</button><dialog ref={zoom} aria-label={'Verified artwork for '+title} onClose={()=>zoomOpener.current?.focus()}><button onClick={()=>zoom.current?.close()}>Close image</button><img src={preview} alt={'Verified artwork for '+title}/></dialog></figure>}
 </section>;
}
