import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {audiobookRequest,type BookDetail} from '../audiobooks/audiobook-api';
import type {BrowserDeviceKey} from './device-key';
import type {DeviceStore,OfflineSelectionSummary} from './device-store';
import {downloadOfflineBook,downloadOfflineTrack,requestOfflineBookManifest} from './range-download';
import {ColdBookSetup} from './ColdBookSetup';
import {OfflineTrackPlayer} from './offline-player';

type DownloadIdentity={leaseToken:string;signer:CryptoKey;deviceKey:BrowserDeviceKey;deviceId:string};
type BookRequest=DownloadIdentity&{kind:'book';bookId:string;manifestToken?:string};
type DownloadRequest=BookRequest|(DownloadIdentity&{kind?:'track';manifestToken:string});
type OpenedBook={owner:string;id:string;chapterIds:string[]};
const sameBookRequest=(a:BookRequest,b:BookRequest)=>a.bookId===b.bookId&&a.deviceId===b.deviceId&&a.leaseToken===b.leaseToken&&a.deviceKey===b.deviceKey&&a.signer===b.signer&&a.manifestToken===b.manifestToken;
type View={owner:string;status:'loading'|'ready'|'locked'|'error';items:OfflineSelectionSummary[];usedBytes:number;limitBytes:number;unavailable:number;message:string};
type Session={owner:string;signal:AbortSignal;player:OfflineTrackPlayer;refresh:()=>Promise<boolean>;download:AbortController|null;busy:boolean;selectionGeneration:number;resumeBook:{request:BookRequest;manifestToken:string}|null};
const empty=(owner:string,status:View['status'],message=''):View=>({owner,status,items:[],usedBytes:0,limitBytes:0,unavailable:0,message});
/** Not registered in AppRoutes. The caller must supply a previously enrolled,
 * unlocked store and a separately authorized signed download request. */
type BookLabel=Pick<BookDetail,'title'|'author'>;
const formatSize=(bytes:number)=>bytes>=2**30
 ?new Intl.NumberFormat(undefined,{maximumFractionDigits:1}).format(bytes/2**30)+' GB'
 :new Intl.NumberFormat(undefined,{maximumFractionDigits:1}).format(bytes/2**20)+' MB';
const searchKey=(value:string)=>value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLocaleLowerCase();
export function OfflineDevicePage({store,profileId,downloadRequest,shelf=false,restartBookId=null,repairRestart,repairBusy=false}:{store:DeviceStore;profileId:string;downloadRequest?:DownloadRequest;shelf?:boolean;restartBookId?:string|null;repairRestart?:(bookId:string)=>Promise<void>;repairBusy?:boolean}){
 const [failedBooks,setFailedBooks]=useState<{owner:string;ids:ReadonlySet<string>}|null>(null);
 const audio=useRef<HTMLAudioElement>(null),heading=useRef<HTMLHeadingElement>(null),session=useRef<Session|null>(null),owner=profileId.toLowerCase(),[view,setView]=useState<View>(()=>empty(owner,'loading')),[busy,setBusy]=useState(false),[openedBook,setOpenedBook]=useState<OpenedBook|null>(null);
 useEffect(()=>{
  const controller=new AbortController();let access:AbortSignal;
  try{access=store.accessSignal(owner);}catch{setView(empty(owner,'locked','Offline access is locked.'));return;}
  const signal=AbortSignal.any([controller.signal,access]),player=new OfflineTrackPlayer(store,audio.current!),current:Session={owner,signal,player,download:null,busy:false,selectionGeneration:0,resumeBook:null,refresh:async()=>false};let refreshGeneration=0;
  current.refresh=async()=>{const generation=++refreshGeneration;try{const value=await store.listVerifiedSelections(owner,signal);if(!signal.aborted&&generation===refreshGeneration){setView({owner,status:'ready',...value,message:''});return true;}}catch{if(!signal.aborted&&generation===refreshGeneration)setView(empty(owner,'error','Downloads need attention before they can be listed.'));}return false;};
  const locked=()=>{current.download?.abort();current.resumeBook=null;current.selectionGeneration++;player.close();if(!controller.signal.aborted){setBusy(false);setOpenedBook(null);setView(empty(owner,'locked','Offline access is locked. Reconnect and verify this device.'));}};
  access.addEventListener('abort',locked,{once:true});session.current=current;setBusy(false);setOpenedBook(null);setFailedBooks(null);setView(empty(owner,'loading'));void current.refresh();
  return()=>{controller.abort();current.download?.abort();access.removeEventListener('abort',locked);player.dispose();if(session.current===current)session.current=null;};
 },[store,owner]);
 const shown=view.owner===owner?view:empty(owner,'loading');
 const [query,setQuery]=useState('');
 const [labels,setLabels]=useState<{owner:string;books:Map<string,BookLabel|null>}>({owner,books:new Map()});
 const bookLabels=labels.owner===owner?labels.books:new Map<string,BookLabel|null>();
 useEffect(()=>{
  if(!shelf||shown.status!=='ready'||shown.owner!==owner)return;
  const controller=new AbortController();
  const ids=shown.items.filter(item=>item.kind==='book').map(item=>item.id);
  let cursor=0;
  const readLabels=async()=>{
   while(cursor<ids.length&&!controller.signal.aborted){
    const id=ids[cursor++]!;
    let label:BookLabel|null=null;
    try{
     const result=await audiobookRequest<BookDetail>('/api/audiobooks/'+encodeURIComponent(id),{headers:{'X-Expected-Profile-Id':owner},signal:controller.signal});
     label={title:result.title,author:result.author};
    }catch{/* The saved book stays playable if its online details are unavailable. */}
    if(!controller.signal.aborted)setLabels(last=>{const books=new Map(last.owner===owner?last.books:undefined);books.set(id,label);return {owner,books};});
   }
  };
  for(let i=0;i<Math.min(ids.length,4);i++)void readLabels();
  return()=>controller.abort();
 },[owner,shelf,shown.status,shown.items]);
 const items=shelf?shown.items.filter(item=>item.kind==='book'):shown.items;
 const terms=searchKey(query).trim().split(/\s+/).filter(Boolean);
 const visibleItems=!shelf||!terms.length?items:items.filter(item=>{
  const book=bookLabels.get(item.id);
  return !!book&&terms.every(term=>searchKey(book.title+' '+(book.author??'')).includes(term));
 });
 const waitingForLabels=items.some(item=>!bookLabels.has(item.id));
 const unsearchable=items.filter(item=>bookLabels.get(item.id)===null).length;
 const load=async(item:OfflineSelectionSummary)=>{const current=session.current;if(!current||current.owner!==owner||current.signal.aborted||current.busy||item.kind!=='track'||item.state!=='ready')return;const generation=++current.selectionGeneration;const ok=await current.player.open(item.id,owner);if(!current.signal.aborted&&current.selectionGeneration===generation&&!ok)setView(value=>value.owner===owner?{...value,message:'This download could not be verified for playback.'}:value);};
 const remove=async(item:OfflineSelectionSummary)=>{const current=session.current;if(!current||current.owner!==owner||current.signal.aborted||current.busy)return;current.busy=true;current.selectionGeneration++;current.player.close();setBusy(true);try{await store.removeVerifiedSelection(item.id,item.revision);if(current.resumeBook?.request.bookId.toLowerCase()===item.id)current.resumeBook=null;if(!current.signal.aborted)setOpenedBook(value=>value?.id===item.id?null:value);if(await current.refresh()&&!current.signal.aborted){setView(value=>value.owner===owner?{...value,message:'Download removed from this device.'}:value);heading.current?.focus();}}catch{if(!current.signal.aborted)setView(value=>value.owner===owner?{...value,message:'This download could not be removed. Refresh and try again.'}:value);}finally{current.busy=false;if(!current.signal.aborted)setBusy(false);}};
 const showChapters=async(item:OfflineSelectionSummary)=>{
  const current=session.current;if(!current||current.owner!==owner||current.signal.aborted||current.busy||item.kind!=='book'||item.state==='expired'||(item.state!=='ready'&&!item.groupProgress?.ready))return;
  const generation=++current.selectionGeneration;
  const verified=await store.getPlayableBook(item.id);
  if(current.signal.aborted||current.selectionGeneration!==generation||current.busy)return;
  if(verified?.kind==='book'&&verified.id===item.id){setOpenedBook({owner,id:item.id,chapterIds:verified.parts.map(part=>part.id)});return;}
  setOpenedBook(value=>value?.owner===owner&&value.id===item.id?null:value);
  if(shelf&&item.state==='ready'&&!item.groupProgress)setFailedBooks(value=>({owner,ids:new Set([...(value?.owner===owner?value.ids:[]),item.id])}));
  setView(value=>value.owner===owner?{...value,message:'This audiobook could not be verified for playback.'}:value);
 };
 const loadChapter=async(book:OpenedBook,chapterId:string)=>{
  const current=session.current;if(!current||current.owner!==owner||current.signal.aborted||current.busy||book.owner!==owner)return;
  // A superseded verification is not a failed verification of the
  // chapter the listener most recently selected.
  const generation=++current.selectionGeneration;
  const ok=await current.player.openBookPart(book.id,chapterId,owner);
  if(!current.signal.aborted&&current.selectionGeneration===generation&&!ok)setView(value=>value.owner===owner?{...value,message:'This chapter could not be verified for playback.'}:value);
 };
 const download=async()=>{
  const current=session.current,request=downloadRequest;if(!current||current.owner!==owner||current.signal.aborted||current.busy||!request)return;
  current.busy=true;const controller=new AbortController();current.download=controller;setBusy(true);
  const signal=AbortSignal.any([current.signal,controller.signal]),options={store,profileId:owner,leaseToken:request.leaseToken,signer:request.signer,deviceKey:request.deviceKey,deviceId:request.deviceId,selected:true,signal};
  try{
   if(request.kind==='book'){
    const saved=current.resumeBook,bookId=request.bookId;
    const manifestToken=saved&&sameBookRequest(saved.request,request)?saved.manifestToken:request.manifestToken??await requestOfflineBookManifest({...options,bookId});
    signal.throwIfAborted();current.resumeBook={request:{...request},manifestToken};
    await downloadOfflineBook({...options,bookId,manifestToken});
    current.resumeBook=null;
   }else await downloadOfflineTrack({...options,manifestToken:request.manifestToken});
   await current.refresh();
  }catch{
   if(!current.signal.aborted&&await current.refresh())setView(value=>value.owner===owner?{...value,message:controller.signal.aborted?'Download paused; verified parts were kept.':'Download could not be completed. Verified parts were kept.'}:value);
  }finally{
   current.busy=false;if(current.download===controller)current.download=null;if(!current.signal.aborted)setBusy(false);
  }
 };
 const resumable=session.current?.owner===owner?session.current.resumeBook:null;
 const downloadLabel=downloadRequest?.kind==='book'?(resumable&&sameBookRequest(resumable.request,downloadRequest)?'Resume selected audiobook':'Save selected audiobook for offline'):'Save selected track for offline';
 return <section aria-labelledby="offline-device-title"><h1 id="offline-device-title" ref={heading} tabIndex={-1}>{shelf?'Downloads':'Downloads on this device'}</h1>{shelf&&<p>Saved on this device</p>}
  {shown.status==='loading'&&<p role="status">Checking downloads…</p>}{shown.status!=='loading'&&shown.status!=='ready'&&<p role="status">{shown.message}</p>}
  {shown.status==='ready'&&<>{shelf?<div className="offline-shelf-summary">
   <p><strong>{items.length}</strong> {items.length===1?'audiobook':'audiobooks'} on this device <span aria-hidden="true">·</span> {formatSize(shown.usedBytes)} used</p>
   {items.length>0&&<label className="offline-shelf-search">Find a downloaded audiobook<input type="search" placeholder="Title or author" value={query} onChange={event=>setQuery(event.currentTarget.value)}/></label>}
   {terms.length>0&&<p role="status">{visibleItems.length} {visibleItems.length===1?'match':'matches'}{waitingForLabels?' · Looking up audiobook titles…':unsearchable?' · Some titles aren’t available to search. Clear search to see all saved books.':''}</p>}
   </div>:<p>Device storage: {shown.usedBytes.toLocaleString()} of {shown.limitBytes.toLocaleString()} bytes used.</p>}{shown.unavailable>0&&<p>Some downloads need repair before they can be managed here.</p>}{shown.message&&<p role="status">{shown.message}</p>}
   {downloadRequest&&<button type="button" disabled={busy} onClick={()=>void download()}>{downloadLabel}</button>}{busy&&session.current?.download&&<button type="button" onClick={()=>session.current?.download?.abort()}>Pause download</button>}
   {items.length===0?<p>{shelf?'No audiobooks downloaded on this device yet.':'No verified downloads on this device.'}</p>:<ul className={shelf?'offline-shelf-books':undefined}>{visibleItems.map(item=>{const unverified=failedBooks?.owner===owner&&failedBooks.ids.has(item.id);return <li key={item.id}>{shelf&&<div><h2>{bookLabels.get(item.id)?.title||'Saved audiobook'}</h2>{bookLabels.get(item.id)?.author&&<p>{bookLabels.get(item.id)?.author}</p>}</div>} {shelf&&!unverified&&item.state==='ready'&&item.id===restartBookId&&<p><strong>Ready after restarting this browser</strong> · <a className="offline-player-link" href="/offline-launch/">Open offline player</a></p>}<span>{!shelf&&`${item.kind==='track'?'Track':'Audiobook'} ${item.id.slice(0,8)} · `}{unverified?'Needs download repair':item.state==='expired'?'Expired':item.state==='staging'?(item.groupProgress?.ready?`${item.groupProgress.ready} of ${item.groupProgress.total} sections saved`:'Incomplete'):'Saved'} · {shelf?formatSize(item.bytes):item.bytes.toLocaleString()+' expected bytes'}</span>{shelf&&(unverified||item.state!=='ready')&&<Link to={'/audiobooks/'+encodeURIComponent(item.id)}>Open audiobook to retry</Link>}{item.kind==='track'&&item.state==='ready'&&<button type="button" disabled={busy} onClick={()=>void load(item)}>Load for playback</button>}
    {item.kind==='book'&&!unverified&&(item.state==='ready'||!!item.groupProgress?.ready)&&<><button type="button" disabled={busy} onClick={()=>void showChapters(item)}>{item.state==='ready'?(shelf?'Play offline':'Show audiobook chapters'):'Play saved chapters'}</button>
    {openedBook?.owner===owner&&openedBook.id===item.id&&<ol aria-label="Verified audiobook chapters">{openedBook.chapterIds.map((chapterId,index)=><li key={chapterId}><button type="button" disabled={busy} onClick={()=>void loadChapter(openedBook,chapterId)}>Load chapter {index+1}</button></li>)}</ol>}</>}{shelf&&!unverified&&repairRestart&&item.state==='ready'&&(!restartBookId||item.id===restartBookId)&&<details><summary>{restartBookId?'Repair offline player':'Set up offline player'}</summary><p>Use only on your personal browser. This prepares this book to open after a restart, using the audio already saved here.</p><button type="button" disabled={busy||repairBusy} onClick={()=>void repairRestart(item.id)}>{repairBusy?'Checking offline setup…':'Prepare this personal browser'}</button></details>}
    {shelf?<details><summary>Manage download</summary><button type="button" disabled={busy||repairBusy} onClick={()=>void remove(item)}>Remove download</button></details>:<button type="button" disabled={busy} onClick={()=>void remove(item)}>Remove {item.kind==='track'?'track':'audiobook'} {item.id.slice(0,8)}</button>}</li>;})}</ul>}
  </>}
  {import.meta.env.VITE_OFFLINE_BOOK_PILOT==='true'&&shown.status==='ready'&&downloadRequest?.kind==='book'
   &&shown.items.some(item=>item.id===downloadRequest.bookId.toLowerCase()&&item.kind==='book'&&item.state==='ready')
   &&<ColdBookSetup profile={owner} device={downloadRequest.deviceId} book={downloadRequest.bookId} store={store}/>}
  <audio ref={audio} controls aria-label="Offline audio" />
 </section>;
}
