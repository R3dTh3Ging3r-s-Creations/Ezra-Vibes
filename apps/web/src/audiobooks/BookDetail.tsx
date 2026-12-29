import {BookCover} from './BookCover';
import {bookLabel} from './book-label';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {nextAudioRepresentation,probeOriginalAudio} from '../music/playback-format-policy';
import {usePlayback} from '../music/PlaybackProvider';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
import {audiobookRequest,createAudiobookBookmark,BookmarkCreateContractChanged,AudiobookHttpError,type BookChapter,type BookDetail as Book,type BookProgress} from './audiobook-api';
import {notifyAudiobookSaveFailure} from './progress-notifications';
import {EditMetadataField} from '../music/EditTrackTitle';
import {managedAdminMode} from '../admin/managed-admin-mode';
import {canEditSharedMetadata} from '../admin/shared-metadata-access';
import {AudiobookListeningTracker} from '../listening/audiobook-listening-tracker';
import {createGuardedProgressWriter} from './guarded-progress-writer';
import {listeningSettingsChannel,loadListeningSettings,submitAudiobookListen,type SettingsNotification} from '../listening/listening-api';
import { BookDownloadAction, offlineBookPilot } from '../offline/BookDownloadAction';
import {BookDetailsPanel} from './BookDetailsPanel';
import {EditBookCredits} from './EditBookCredits';
import {MatchAudiobookPreview} from './MatchAudiobookPreview';
import './BookDetail.css';

type Bookmark={id:string;chapterId:string;positionMs:number;label:string};
type ChapterWithMime=BookChapter & {mimeType?:string|null};
type BookEdit={target:{kind:'book';bookId:string}|{kind:'chapter';bookId:string;chapterId:string};field:'title'|'author';label:string};
type ActiveBookEdit=BookEdit&{profileId:string;bookFieldVersion:1|undefined};
const rounded=(value:number)=>Number.isFinite(value)?Math.max(0,Math.round(value)):0;
const experimentalContinuity=import.meta.env.VITE_SESSION_RECOVERY==='true';
const clock=(milliseconds:number)=>{const seconds=Math.floor(milliseconds/1000),hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60);return hours?`${hours}:${String(minutes).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`:`${minutes}:${String(seconds%60).padStart(2,'0')}`;};

// Keep a single ordered writer across route unmounts and quick returns. The
// server verifies the expected profile before accepting every queued write.
type SaveFailure={message:string;local:BookProgress};
type Writer={write:(value:BookProgress)=>void;initialize:(revision:number)=>void;settle:()=>Promise<void>;subscribe:(listener:(failure:SaveFailure)=>void)=>()=>void;abort:()=>void;suspend?:()=>void;resume?:(latest?:BookProgress)=>Promise<void>;resumeDetached?:()=>void};
const writers=new Map<string,Writer>();
function progressWriter(profileId:string,base:string,bookId:string):Writer{
 const key=`${profileId}:${base}`,existing=writers.get(key);if(existing)return existing;
 const controller=new AbortController(),listeners=new Set<(failure:SaveFailure)=>void>();let next:BookProgress|undefined,running:Promise<void>|null=null,revision:number|null=null,blocked:SaveFailure|null=null;
 // Retain a failed writer across client-side navigation so a final save that
 // fails after unmount cannot disappear without informing its owner.
 const discard=()=>{if(!running&&!listeners.size&&!blocked&&writers.get(key)===writer)writers.delete(key);};
 const drain=()=>{
  if(running||controller.signal.aborted)return;
  running=(async()=>{while(next&&!controller.signal.aborted){
   const value=next;next=undefined;
   try{
    if(revision===null)throw Error('Your listening position is unavailable. Reopen this book to try again.');
    const result=await audiobookRequest<{revision:number}>(`${base}/progress`,{method:'PUT',body:JSON.stringify({...value,expectedRevision:revision}),headers:{'X-Expected-Profile-Id':profileId},signal:controller.signal,keepalive:true});
    if(!Number.isSafeInteger(result.revision)||result.revision!==revision+1)throw Error('Your listening position could not be confirmed. Reopen this book to check it.');
    revision=result.revision;
   }catch(reason){if(!controller.signal.aborted){const detail=(reason as Error).message;blocked={message:detail?.startsWith('Listening position changed on another device')?`${detail} Saving has stopped.`:'Your listening position might not be saved. Saving has stopped. Reload the saved position to check where you left off.',local:{...(next??value)}};next=undefined;notifyAudiobookSaveFailure({profileId,bookId,message:blocked.message});for(const listener of listeners)listener(blocked);}}
  }})().finally(()=>{running=null;discard();});
 };
 const writer:Writer={
  write:value=>{if(controller.signal.aborted)return;if(blocked){blocked={...blocked,local:{...value}};for(const listener of listeners)listener(blocked);return;}next={...value};drain();},
  initialize:value=>{if(!Number.isSafeInteger(value)||value<0)throw Error('Your listening position is unavailable. Reopen this book to try again.');revision=value;},
  settle:async()=>{while(running)await running;},
  subscribe:listener=>{listeners.add(listener);if(blocked)listener(blocked);return()=>{listeners.delete(listener);discard();};},
  abort:()=>{next=undefined;controller.abort();writers.delete(key);},
 };
 writers.set(key,writer);return writer;
}
let verifiedWriterProfile:string|null=null,writerVerificationGeneration=0;
const clearWriters=()=>{verifiedWriterProfile=null;for(const writer of writers.values())writer.abort();};
window.addEventListener('members-access-expired',clearWriters);
window.addEventListener('member-profile-changed',clearWriters);
window.addEventListener('members-access-suspending',event=>{verifiedWriterProfile=null;if(event instanceof CustomEvent&&Number.isSafeInteger(event.detail?.generation))writerVerificationGeneration=event.detail.generation;for(const writer of writers.values())writer.suspend?.();});
window.addEventListener('members-access-verified',event=>{if(!(event instanceof CustomEvent)||event.detail?.generation!==writerVerificationGeneration||typeof event.detail?.profileId!=='string')return;verifiedWriterProfile=event.detail.profileId;for(const [key,writer] of writers)if(key.startsWith(`guarded:${verifiedWriterProfile}:`))writer.resumeDetached?.();});
function guardedProgressWriter(profileId:string,base:string,bookId:string):Writer{
 const key=`guarded:${profileId}:${base}`,existing=writers.get(key);if(existing)return existing;
 let writer:Writer;const guarded=createGuardedProgressWriter(profileId,bookId,reason=>notifyAudiobookSaveFailure({profileId,bookId,message:reason.message}),()=>{if(writers.get(key)===writer)writers.delete(key);},()=>{if(verifiedWriterProfile===profileId)writer.resumeDetached?.();});writer={...guarded,abort:()=>{guarded.abort();if(writers.get(key)===writer)writers.delete(key);}};writers.set(key,writer);return writer;
}

export function BookDetail({bookId:id,isOpen,ownerProfile,verified=true}:{bookId:string;isOpen:boolean;ownerProfile?:string;verified?:boolean}){
 const base=`/api/audiobooks/${encodeURIComponent(id)}`;
 const {memberAccess,setAudiobook,refreshMembers}=usePlayback();
 const profileId=ownerProfile??memberAccess?.session?.profileId??'';
 const access=useRef(true);access.current=!experimentalContinuity||verified;
 const [book,setBook]=useState<Book|null>(null),[selected,setSelected]=useState(''),[position,setPosition]=useState(0),[playing,setPlaying]=useState(false),[ready,setReady]=useState(false);
 const [error,setError]=useState(''),[message,setMessage]=useState(''),[canConvert,setCanConvert]=useState(false),[format,setFormat]=useState<'original'|'mp3'>('original');
 const [saveError,setSaveError]=useState<SaveFailure|null>(null);
 const [speed,setSpeed]=useState(1),[sleepMinutes,setSleepMinutes]=useState(0);
 const [bookmarks,setBookmarks]=useState<Bookmark[]>([]),[label,setLabel]=useState(''),[bookmarkBusy,setBookmarkBusy]=useState(false);
 const [bookmarkRead,setBookmarkRead]=useState<'loading'|'unavailable'|'ready'>('loading');
 const formatRequest=useRef<AbortController|null>(null),formatEpoch=useRef(0),formatAttempted=useRef(false);
 const [formatRetry,setFormatRetry]=useState(0);
 const bookmarkReader=useRef<AbortController|null>(null);
 const [bookmarkContractChanged,setBookmarkContractChanged]=useState<string|null>(null);
 const [bookmarkUncertain,setBookmarkUncertain]=useState(false),bookmarkPending=useRef(false),bookmarkNeedsRefresh=useRef(false);
 const [recoveryEpoch,setRecoveryEpoch]=useState(0),bookmarksLoaded=useRef(false);
 const [chapterLimit,setChapterLimit]=useState(50);
 const chapterList=useRef<HTMLOListElement>(null);
 const revealFocus=useRef<{bookId:string;profileId:string;chapterId:string}|null>(null);
 const [editing,setEditing]=useState<ActiveBookEdit|null>(null),[metadataMessage,setMetadataMessage]=useState('');
 const [creditEditor,setCreditEditor]=useState<{bookId:string;profile:string}|null>(null);
 const [matchPreview,setMatchPreview]=useState<{bookId:string;profile:string;generation:number}|null>(null);
 const metadataFocus=useRef<string|null>(null),metadataRevision=useRef(0);
 const isOpenRef=useRef(isOpen);isOpenRef.current=isOpen;
 const audio=useRef<HTMLAudioElement>(null),owner=useRef<AbortController|null>(null),write=useRef<Writer|null>(null);
 useLayoutEffect(()=>{if(!experimentalContinuity)return;if(!verified){owner.current?.abort();write.current?.suspend?.();autoplay.current=false;listening.current?.setContext(null,null,null,null,'');}else if(owner.current?.signal.aborted){owner.current=new AbortController();setRecoveryEpoch(value=>value+1);const item=currentChapter.current,latest=item&&metadataReady.current&&currentPosition.current!==lastSaved.current?{chapterId:item.id,positionMs:rounded(currentPosition.current),completed:false}:undefined;if(latest)lastSaved.current=latest.positionMs;void write.current?.resume?.(latest);}},[verified]);
 const listening=useRef<AudiobookListeningTracker|null>(null);
 if(!listening.current)listening.current=new AudiobookListeningTracker({now:()=>performance.now(),loadSettings:loadListeningSettings,submit:submitAudiobookListen});
 const currentChapter=useRef<ChapterWithMime|null>(null),pendingPosition=useRef(0),currentPosition=useRef(0),lastSaved=useRef(0),metadataReady=useRef(false),autoplay=useRef(false),finished=useRef(false),stopping=useRef(false),switching=useRef(false);
 const currentBook=useRef<Book|null>(null);currentBook.current=book;
 const previouslyOpen=useRef(isOpen);
 const chapter=(book?.chapters as ChapterWithMime[]|undefined)?.find(item=>item.id===selected)??null;
 const session=memberAccess?.session;
 const canEdit=import.meta.env.MODE !== 'guest' && isOpen&&session?.role==='admin'&&!!profileId&&profileId===session.profileId;
 const canEditFields=canEdit&&canEditSharedMetadata({session,kind:'audiobook',managedDeployment:managedAdminMode(session)});
 const mayMatch=canEdit&&verified&&book?.id===id&&book.bookMatching===true;
 const showMatch=mayMatch&&matchPreview?.bookId===id&&matchPreview.profile===profileId&&matchPreview.generation===captureMemberRequestGeneration()&&!editing&&!creditEditor;
 useEffect(()=>{if(matchPreview&&!showMatch)setMatchPreview(null);},[matchPreview,showMatch]);
 function closeMatchPreview(){
  metadataFocus.current='book:match';
  setMatchPreview(null);
 }
 const mayEditCredits=canEdit&&verified&&book?.id===id&&book.bookCreditsEditing===true;
 const showCreditsEditor=mayEditCredits&&creditEditor?.bookId===id&&creditEditor.profile===profileId&&!editing;
 useEffect(()=>{if(creditEditor&&!showCreditsEditor)setCreditEditor(null);},[creditEditor,showCreditsEditor]);
 function closeCreditsEditor(){
  metadataFocus.current='book:credits';
  setCreditEditor(null);
 }
 const creditDisplayScope=useRef({id,profileId,isOpen,verified});
 creditDisplayScope.current={id,profileId,isOpen,verified};
 function creditsSaved(){
  const active=owner.current;
  if(!active||active.signal.aborted)return;
  const revision=++metadataRevision.current;
  const generation=captureMemberRequestGeneration();
  const signal=active.signal;
  const current=()=>{
   const scope=creditDisplayScope.current;
   return !signal.aborted&&captureMemberRequestGeneration()===generation&&metadataRevision.current===revision&&scope.id===id&&scope.profileId===profileId&&scope.isOpen&&scope.verified;
  };
  setMetadataMessage('Book credits saved. Refreshing book details...');
  closeCreditsEditor();
  void audiobookRequest<Book>(base,{signal,headers:{'X-Expected-Profile-Id':profileId}}).then(latest=>{
   if(!current())return;
   if(latest.id!==id)throw Error('Wrong audiobook');
   setBook(previous=>{
    if(!current()||previous?.id!==id)return previous;
    const {bookCredits:_,...rest}=previous;
    return latest.bookCredits?{...rest,bookCredits:latest.bookCredits}:rest;
   });
   setMetadataMessage('Book credits saved.');
  }).catch(()=>{
   if(current())setMetadataMessage('Book credits saved, but Book Details could not refresh. Reopen this book to check.');
  });
 }
 const bookFieldVersion=canEditFields&&session?.audiobookFieldEditorVersion===1?1:undefined;
 const editingCurrent=!!editing&&canEditFields&&editing.profileId===profileId&&editing.bookFieldVersion===bookFieldVersion;
 function beginBookEdit(edit:BookEdit){
  if(canEditFields&&!creditEditor&&!matchPreview)setEditing({...edit,profileId,bookFieldVersion});
 }
 useEffect(()=>{if(editing&&!editingCurrent)setEditing(null);},[editing,editingCurrent]);
 function restoreMetadataFocus(){
  if(!metadataFocus.current)return;
  if(!isOpenRef.current){metadataFocus.current=null;return;}
  const button=Array.from(document.querySelectorAll<HTMLButtonElement>('[data-book-edit]')).find(item=>item.dataset.bookEdit===metadataFocus.current);
  (button??document.getElementById('audiobook-book-heading'))?.focus();metadataFocus.current=null;
 }
 useEffect(()=>{if(!editing&&!creditEditor&&!matchPreview)restoreMetadataFocus();},[editing,creditEditor,matchPreview]);

 function metadataSaved(value:string|null,warning?:'restored'|'uncertain'){
  const edit=editing,active=owner.current;if(!edit||!active||active.signal.aborted)return;
  const revision=++metadataRevision.current;
  setMetadataMessage(warning==='uncertain'?'The correction may have been saved. Check the refreshed book before trying again.':warning==='restored'?'The source value was restored. Refresh the book if the displayed value does not update.':'');
  if(value!==null)setBook(current=>{
   if(!current)return current;
   if(edit.target.kind==='chapter'){const chapterId=edit.target.chapterId;return {...current,chapters:current.chapters.map(item=>item.id===chapterId?{...item,title:value}:item)};}
   return {...current,[edit.field]:value};
  });
  const signal=active.signal;
  void audiobookRequest<Book>(base,{signal,headers:{'X-Expected-Profile-Id':profileId}}).then(latest=>{
   if(!signal.aborted&&revision===metadataRevision.current)setBook(current=>current?{...latest,progress:current.progress}:current);
  }).catch(()=>{if(!signal.aborted&&revision===metadataRevision.current)setMetadataMessage('The correction may have been saved, but the book could not refresh. Reopen it to check.');});
 }

 async function readBookmarks(controller:AbortController,current:()=>boolean){
  if(bookmarkReader.current===controller||!current()||!profileId)return;
  bookmarkReader.current=controller;setBookmarkRead('loading');
  try{
   const value=await audiobookRequest<Bookmark[]>(base+'/bookmarks',{signal:controller.signal,headers:{'X-Expected-Profile-Id':profileId}});
   if(current()){bookmarksLoaded.current=true;setBookmarks(value);setBookmarkRead('ready');}
  }catch{if(current())setBookmarkRead('unavailable');}
  finally{if(bookmarkReader.current===controller)bookmarkReader.current=null;}
 }
 function retryBookmarks(){
  const controller=owner.current;if(!controller)return;
  void readBookmarks(controller,()=>owner.current===controller&&!controller.signal.aborted&&(!experimentalContinuity||access.current));
 }

 useEffect(()=>{
  if(!profileId)return;
  const controller=new AbortController();owner.current=controller;bookmarksLoaded.current=false;bookmarkPending.current=false;bookmarkNeedsRefresh.current=false;setBookmarkUncertain(false);setBookmarkContractChanged(null);setBook(null);setSelected('');setPosition(0);setError('');setSaveError(null);setMessage('');setBookmarks([]);setBookmarkRead('loading');setBookmarkBusy(false);setChapterLimit(50);
  const current=()=>!controller.signal.aborted;
  const writer:Writer=experimentalContinuity?guardedProgressWriter(profileId,base,id):progressWriter(profileId,base,id);write.current=writer;
  const unsubscribe=writer.subscribe(reason=>{if(experimentalContinuity?write.current===writer&&access.current&&!owner.current?.signal.aborted:current())setSaveError(reason);});
  const stop=(event?:Event)=>{controller.abort();owner.current?.abort();listening.current?.setContext(null,null,null,null,'');write.current=null;if(experimentalContinuity&&event)writer.abort();stopping.current=true;const element=audio.current;element?.pause();element?.removeAttribute('src');element?.load();currentChapter.current=null;metadataReady.current=false;};
  const suspend=()=>{if(experimentalContinuity){access.current=false;if(bookmarkPending.current){bookmarkNeedsRefresh.current=true;bookmarksLoaded.current=false;setBookmarkUncertain(true);setBookmarkBusy(true);}controller.abort();owner.current?.abort();writer.suspend?.();autoplay.current=false;listening.current?.setContext(null,null,null,null,'');}};
  window.addEventListener('members-access-expired',stop);
  window.addEventListener('member-profile-changed',stop);
  window.addEventListener('members-access-suspending',suspend);
  const headers={'X-Expected-Profile-Id':profileId};
  void Promise.resolve().then(()=>experimentalContinuity?writer.resume?.():undefined).then(()=>writer.settle()).then(()=>{if(!current())throw new DOMException('Request superseded','AbortError');return audiobookRequest<Book>(base,{signal:controller.signal,headers});}).then(value=>{
   if(!current())return;writer.initialize(value.progress===null?0:value.progress.revision as number);setBook(value);
   const saved=value.progress,initial=value.chapters.find(item=>item.id===saved?.chapterId)??value.chapters[0];
   const pos=saved?.chapterId===initial?.id?saved.positionMs:0;
   pendingPosition.current=currentPosition.current=lastSaved.current=rounded(pos);setPosition(rounded(pos));setSelected(initial?.id??'');
  }).catch(reason=>{if(current())setError((reason as Error).message);});
  void readBookmarks(controller,current);
  return()=>{
   const item=currentChapter.current;
   if((experimentalContinuity?access.current&&!!owner.current&&!owner.current.signal.aborted:current())&&item&&metadataReady.current&&!switching.current&&!finished.current&&currentPosition.current!==lastSaved.current)
    writer.write({chapterId:item.id,positionMs:rounded(currentPosition.current),completed:false});
   stop();unsubscribe();window.removeEventListener('members-access-expired',stop);window.removeEventListener('member-profile-changed',stop);window.removeEventListener('members-access-suspending',suspend);
  };
 },[base,profileId]);

 useEffect(()=>{
  if(!experimentalContinuity||!verified||!recoveryEpoch||!profileId)return;
  const controller=owner.current;if(!controller||controller.signal.aborted)return;let live=true;
  const current=()=>live&&access.current&&owner.current===controller&&!controller.signal.aborted,headers={'X-Expected-Profile-Id':profileId};
  if(!currentBook.current)void Promise.resolve().then(()=>write.current?.resume?.()).then(()=>write.current?.settle()).then(()=>{if(!current())throw new DOMException('Request superseded','AbortError');return audiobookRequest<Book>(base,{signal:controller.signal,headers});}).then(value=>{
   if(!current()||currentBook.current)return;write.current?.initialize(value.progress===null?0:value.progress.revision as number);setBook(value);setError('');const saved=value.progress,initial=value.chapters.find(item=>item.id===saved?.chapterId)??value.chapters[0],pos=saved?.chapterId===initial?.id?saved.positionMs:0;
   pendingPosition.current=currentPosition.current=lastSaved.current=rounded(pos);setPosition(rounded(pos));setSelected(initial?.id??'');
  }).catch(()=>{if(current())setError('Audiobook is temporarily unavailable. Reopen it to try again.');});
  if(!bookmarksLoaded.current){setBookmarkBusy(true);void readBookmarks(controller,current).finally(()=>{if(current()&&!bookmarkNeedsRefresh.current)setBookmarkBusy(false);});}
  return()=>{live=false;};
 },[base,profileId,recoveryEpoch,verified]);

 useEffect(()=>{
  const element=audio.current,controller=owner.current;if(!element||!controller||controller.signal.aborted)return;
  ++formatEpoch.current;formatRequest.current?.abort();formatRequest.current=null;formatAttempted.current=false;
  switching.current=true;stopping.current=true;currentChapter.current=null;element.pause();element.removeAttribute('src');element.load();
  metadataReady.current=false;finished.current=false;setReady(false);setPlaying(false);setCanConvert(false);
  if(!chapter?.available||!chapter.mediaItemId){stopping.current=false;return;}
  currentChapter.current=chapter;
  const mime=chapter.mimeType;setCanConvert(format==='original'&&!!mime&&!element.canPlayType(mime));
  element.src=`/api/media/${encodeURIComponent(chapter.mediaItemId)}${format==='mp3'?'?format=mp3':''}`;
  element.load();stopping.current=false;
  return()=>{++formatEpoch.current;formatRequest.current?.abort();formatRequest.current=null;};
 },[chapter?.id,chapter?.mediaItemId,chapter?.available,format,formatRetry]);

 useEffect(()=>{
  const valid=(!experimentalContinuity||verified)&&!!profileId&&book?.id===id&&!!chapter?.available&&!!chapter.mediaItemId;
  listening.current?.setContext(valid?profileId:null,valid?id:null,valid?chapter!.id:null,valid?chapter!.mediaItemId:null,format);
  // Retained audio does not fire a second native playing event on same-profile
  // revalidation. Start a fresh observation at its current verified position.
  const element=audio.current;
  if(experimentalContinuity&&valid&&element&&element.readyState>=HTMLMediaElement.HAVE_CURRENT_DATA&&!element.seeking&&isListeningSource(element))
   listening.current?.playing(element.currentTime);
  return()=>listening.current?.setContext(null,null,null,null,'');
 },[profileId,id,book?.id,chapter?.id,chapter?.mediaItemId,chapter?.available,format,experimentalContinuity?verified:true]);
 useEffect(()=>{
  if(!profileId)return;
  const apply=(value:unknown)=>{if(!value||typeof value!=='object'||owner.current?.signal.aborted)return;const detail=value as SettingsNotification;if(detail.profile===profileId)listening.current?.applySettings(profileId,detail.settings);};
  const local=(event:Event)=>{if(event instanceof CustomEvent)apply(event.detail);};
  let live=true;const sync=()=>{if(!access.current||owner.current?.signal.aborted)return;void loadListeningSettings(profileId).then(settings=>{if(live)apply({profile:profileId,settings});}).catch(()=>{});};
  window.addEventListener(listeningSettingsChannel,local);window.addEventListener('focus',sync);let channel:BroadcastChannel|null=null;
  try{channel=new BroadcastChannel(listeningSettingsChannel);channel.onmessage=event=>apply(event.data);}catch{/* The next chapter refreshes privacy settings. */}
  return()=>{live=false;window.removeEventListener(listeningSettingsChannel,local);window.removeEventListener('focus',sync);channel?.close();};
 },[profileId]);

 useEffect(()=>{
  if(previouslyOpen.current&&!isOpen){
   const item=currentChapter.current;
   if(access.current&&item&&metadataReady.current&&!switching.current&&!finished.current&&currentPosition.current!==lastSaved.current){
    lastSaved.current=rounded(currentPosition.current);
    write.current?.write({chapterId:item.id,positionMs:lastSaved.current,completed:false});
   }
  }
  previouslyOpen.current=isOpen;
 },[isOpen]);

 useEffect(()=>{
  if(!sleepMinutes)return;
  const timer=window.setTimeout(()=>{audio.current?.pause();setSleepMinutes(0);setMessage('Sleep timer finished.');},sleepMinutes*60_000);
  return()=>window.clearTimeout(timer);
 },[sleepMinutes]);

 function save(chapterId:string,positionMs:number,completed=false){
  if(!access.current)return;
  const state={chapterId,positionMs:rounded(positionMs),completed};lastSaved.current=state.positionMs;write.current?.write(state);
  setBook(value=>value?{...value,progress:state}:value);
 }
 function lengthMs(item:ChapterWithMime,element:HTMLAudioElement|null){
  if(item.endMs!==null)return Math.max(0,item.endMs-item.startMs);
  return element&&Number.isFinite(element.duration)?Math.max(0,element.duration*1000-item.startMs):null;
 }
 function bounded(item:ChapterWithMime,value:number){const current=currentChapter.current?.id===item.id&&metadataReady.current?audio.current:null;const length=lengthMs(item,current),positionMs=rounded(value);return length===null?positionMs:Math.min(positionMs,rounded(length));}
 function choose(item:ChapterWithMime,positionMs=0,continuePlaying=false){
  if(!access.current)return;
  if(!item.available||!item.mediaItemId){setMessage('This chapter is unavailable.');return;}
  const next=bounded(item,positionMs),same=item.id===currentChapter.current?.id;
  pendingPosition.current=currentPosition.current=next;setPosition(next);setMessage('');setError('');autoplay.current=continuePlaying;finished.current=false;
  if(same&&audio.current&&metadataReady.current){audio.current.currentTime=(item.startMs+next)/1000;if(continuePlaying)void audio.current.play().catch(()=>setError('Playback could not start. Press Play to try again.'));}
  else {switching.current=true;setFormat('original');setSelected(item.id);}
  save(item.id,next,false);
 }
 function finish(item:ChapterWithMime){
  if(!access.current){audio.current?.pause();return;}
  if(finished.current||currentChapter.current?.id!==item.id)return;finished.current=true;
  const list=currentBook.current?.chapters??[],index=list.findIndex(entry=>entry.id===item.id),next=index<0?undefined:list[index+1];
  const end=lengthMs(item,audio.current)??currentPosition.current;
  currentPosition.current=rounded(end);setPosition(rounded(end));
  if(!next){audio.current?.pause();save(item.id,end,true);setMessage('Book complete.');return;}
  if(!next.available||!next.mediaItemId){audio.current?.pause();save(item.id,end,false);setMessage('The next chapter is unavailable. Playback has stopped.');return;}
  stopping.current=true;audio.current?.pause();stopping.current=false;choose(next,0,true);
 }
 async function convertAudio(explicit=false,resume=false){
  const element=audio.current,item=currentChapter.current,scope=owner.current;
  if(!element||!item?.mediaItemId||!scope||scope.signal.aborted||!access.current||formatRequest.current)return;
  if(!explicit&&(formatAttempted.current||!nextAudioRepresentation({mimeType:item.mimeType??'',current:format,mediaErrorCode:element.error?.code??0,sourceAuthorized:true})))return;
  if(!explicit)formatAttempted.current=true;
  const controller=new AbortController(),epoch=formatEpoch.current,requestGeneration=captureMemberRequestGeneration();formatRequest.current=controller;
  const abort=()=>controller.abort();scope.signal.addEventListener('abort',abort,{once:true});
  const current=()=>!controller.signal.aborted&&!scope.signal.aborted&&owner.current===scope&&access.current&&currentChapter.current===item&&formatEpoch.current===epoch&&captureMemberRequestGeneration()===requestGeneration;
  try{
   const result=await probeOriginalAudio({url:`/api/media/${encodeURIComponent(item.mediaItemId)}`,profileId,signal:controller.signal});
   if(!current())return;
   if(result.kind==='denied'){
    autoplay.current=false;stopping.current=true;element.pause();element.removeAttribute('src');element.load();setReady(false);setPlaying(false);setCanConvert(false);
    window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}));return;
   }
   if(result.kind!=='authorized'||(!explicit&&!nextAudioRepresentation({mimeType:result.mimeType,current:format,mediaErrorCode:4,sourceAuthorized:true}))){setCanConvert(false);return;}
   pendingPosition.current=currentPosition.current;autoplay.current=resume;setError('');
   if(format==='mp3')setFormatRetry(value=>value+1);else setFormat('mp3');
  }catch{if(current())setCanConvert(false);}
  finally{scope.signal.removeEventListener('abort',abort);if(formatRequest.current===controller)formatRequest.current=null;}
 }
 function audioFailure(){
  listening.current?.pause();const element=audio.current,item=currentChapter.current;if(!element||!item||stopping.current)return;
  const resume=autoplay.current||!element.paused||playing;autoplay.current=false;stopping.current=true;element.pause();stopping.current=false;
  setReady(false);setPlaying(false);setCanConvert(format==='mp3'||(element.error?.code??0)===0);
  setError(format==='mp3'?'The converted copy is unavailable. Choose another chapter or contact an administrator.':'Audio is unavailable in this format. Try MP3 conversion; large books may exceed the conversion cache.');
  if(nextAudioRepresentation({mimeType:item.mimeType??'',current:format,mediaErrorCode:element.error?.code??0,sourceAuthorized:true}))void convertAudio(false,resume);
  else void refreshMembers();
 }
 async function toggle(){
  const element=audio.current,item=currentChapter.current;if(!element||!item||!ready)return;
  if(!element.paused||playing){element.pause();return;}
  if(!access.current)return;
  if(book?.progress?.completed){pendingPosition.current=0;currentPosition.current=0;setPosition(0);element.currentTime=item.startMs/1000;save(item.id,0,false);finished.current=false;}
  try{await element.play();setError('');}catch{setCanConvert(format==='original');setError(format==='mp3'&&element.error?'The converted copy is unavailable. Choose another chapter or contact an administrator.':format==='mp3'?'Playback could not start. Press Play to try again.':'Playback could not start. Try the MP3 conversion if this device cannot play the original.');}
 }
 function seek(value:number){
  if(!access.current)return;
  const item=currentChapter.current;if(!item)return;const next=bounded(item,value);
  pendingPosition.current=currentPosition.current=next;setPosition(next);finished.current=false;
  if(audio.current&&metadataReady.current)audio.current.currentTime=(item.startMs+next)/1000;
  save(item.id,next,false);
 }
 async function createBookmark(){
  const controller=owner.current,item=currentChapter.current;if(!controller||controller.signal.aborted||!item||!bookmarksLoaded.current||bookmarkNeedsRefresh.current||bookmarkPending.current)return;
  bookmarkPending.current=true;setBookmarkBusy(true);setError('');try{
   const result=await createAudiobookBookmark<Bookmark>(`${base}/bookmarks`,{contract:book?.bookmarkCreateContract,chapterId:item.id,positionMs:rounded(currentPosition.current),label:label.trim(),profileId,signal:controller.signal});
   if(!controller.signal.aborted){setBookmarks(items=>[...items,result]);setLabel('');setMessage('Bookmark saved.');}
  }catch(reason){
   if(!controller.signal.aborted){
    if(reason instanceof BookmarkCreateContractChanged){
     bookmarkNeedsRefresh.current=true;bookmarksLoaded.current=false;setBookmarkContractChanged(reason.message);setMessage('');
    }else if(reason instanceof TypeError||reason instanceof SyntaxError||reason instanceof AudiobookHttpError&&reason.status>=500){
     // A missing response does not mean this non-idempotent create failed.
     // Fetch only the current list and require review before further edits.
     bookmarkNeedsRefresh.current=true;bookmarksLoaded.current=false;setBookmarkUncertain(true);setMessage('');
     void readBookmarks(controller,()=>owner.current===controller&&!controller.signal.aborted);
    }else setError((reason as Error).message);
   }
  }finally{if(!controller.signal.aborted){bookmarkPending.current=false;setBookmarkBusy(bookmarkNeedsRefresh.current);}}
 }
 async function deleteBookmark(item:Bookmark){
  const controller=owner.current;if(!controller||controller.signal.aborted||bookmarkPending.current)return;bookmarkPending.current=true;setBookmarkBusy(true);setError('');
  try{await audiobookRequest(`${base}/bookmarks/${encodeURIComponent(item.id)}`,{method:'DELETE',headers:{'X-Expected-Profile-Id':profileId},signal:controller.signal});if(!controller.signal.aborted)setBookmarks(items=>items.filter(entry=>entry.id!==item.id));}
  catch(reason){if(!controller.signal.aborted)setError((reason as Error).message);}finally{if(!controller.signal.aborted){bookmarkPending.current=false;setBookmarkBusy(false);}}
 }
 async function reorderBookmark(index:number,delta:number){
  const controller=owner.current,to=index+delta;if(!controller||controller.signal.aborted||bookmarkPending.current||to<0||to>=bookmarks.length)return;
  const reordered=[...bookmarks];[reordered[index],reordered[to]]=[reordered[to]!,reordered[index]!];bookmarkPending.current=true;setBookmarkBusy(true);setError('');
  try{await audiobookRequest(`${base}/bookmarks/order`,{method:'PUT',headers:{'X-Expected-Profile-Id':profileId},body:JSON.stringify({bookmarkIds:reordered.map(item=>item.id)}),signal:controller.signal});if(!controller.signal.aborted)setBookmarks(reordered);}
  catch(reason){if(!controller.signal.aborted)setError((reason as Error).message);}finally{if(!controller.signal.aborted){bookmarkPending.current=false;setBookmarkBusy(false);}}
 }
 const duration=chapter?lengthMs(chapter,currentChapter.current?.id===chapter.id&&metadataReady.current?audio.current:null):null,max=Math.max(1,(duration??Math.max(position,1000))/1000);
 const isListeningSource=(element:HTMLAudioElement)=>{
  const current=currentChapter.current;if(!profileId||!owner.current||owner.current.signal.aborted||element.paused||element.ended||!metadataReady.current||switching.current||!current?.mediaItemId||current.id!==chapter?.id||book?.id!==id)return false;
  return element.getAttribute('src')===`/api/media/${encodeURIComponent(current.mediaItemId)}${format==='mp3'?'?format=mp3':''}`;
 };
 const visibleChapters=book?.chapters.slice(0,chapterLimit)??[];
 const selectedOutside=chapter&&!visibleChapters.some(item=>item.id===chapter.id)?chapter:null;
 function revealMoreChapters(){
  const next=book?.chapters.slice(chapterLimit,chapterLimit+50)??[];
  const first=next.find(item=>item.id!==selectedOutside?.id)??next[0];
  if(!first)return;
  revealFocus.current={bookId:id,profileId,chapterId:first.id};
  setChapterLimit(chapterLimit+50);
 }
 useLayoutEffect(()=>{
  const target=revealFocus.current;
  revealFocus.current=null;
  if(!target||!isOpen||target.bookId!==id||target.profileId!==profileId)return;
  // The reveal button follows the list and might disappear on the last
  // batch. Place focus inside the inserted rows, not after all of them.
  const row=chapterList.current?.querySelector<HTMLElement>('[data-chapter-row="'+CSS.escape(target.chapterId)+'"]');
  const next=row?.querySelector<HTMLElement>('[data-chapter-listen]:not(:disabled), [data-chapter-label][tabindex]');
  next?.focus();
 },[chapterLimit,id,isOpen,profileId]);
 useEffect(()=>{
  if(!book||!chapter||!profileId){setAudiobook(null);return;}
  const {title,author}=bookLabel(book);
  setAudiobook({id,title,author,chapterId:chapter.id,chapter:chapter.title,playing,ready,position:position/1000,duration:duration===null?null:duration/1000,playbackRate:speed,
   saveError:saveError?.message??null,error,message,toggle:()=>void toggle(),stop:()=>audio.current?.pause(),skip:seconds=>seek(position+seconds*1000),seek:seconds=>seek(seconds*1000)});
 },[id,profileId,book?.id,book?.title,book?.author,book?.progress?.completed,chapter?.id,chapter?.title,playing,ready,position,duration,speed,saveError,error,message,setAudiobook]);
 useEffect(()=>()=>setAudiobook(null),[id,profileId,setAudiobook]);
 const hosted = import.meta.env.MODE === 'guest';
 const caption = book && bookLabel(book);
 const chapterIndex = book?.chapters.findIndex(item => item.id === chapter?.id) ?? -1;
 const previousChapter = book?.chapters[chapterIndex - 1];
 const nextChapter = chapterIndex < 0 ? undefined : book?.chapters[chapterIndex + 1];
 const bookmarkForm = <form onSubmit={event=>{event.preventDefault();void createBookmark();}}><label>Bookmark label<input maxLength={1024} value={label} onChange={event=>setLabel(event.target.value)} /></label><button disabled={bookmarkBusy||bookmarkRead!=='ready'||!chapter?.available}>Save bookmark</button></form>;
 return <section className="audiobook-details"><Link to="/audiobooks">← All audiobooks</Link>{bookmarkContractChanged&&<div role="alert"><p>{bookmarkContractChanged}</p><button type="button" onClick={()=>window.location.reload()}>Reload book (stops playback)</button></div>}{bookmarkUncertain&&<div role="alert"><p>A bookmark change may still be processing. Review the refreshed bookmarks and reload this book before making another change.</p><button type="button" onClick={()=>window.location.reload()}>Reload book (stops playback)</button></div>}{error&&<p role="alert">{error}</p>}{saveError&&<div role="alert"><p>{saveError.message}</p><p>Most recent position on this device: {book?.chapters.find(item=>item.id===saveError.local.chapterId)?.title??'Chapter'} · {clock(saveError.local.positionMs)}</p><button type="button" onClick={()=>window.location.reload()}>Reload saved position</button></div>}{message&&<p role="status">{message}</p>}{metadataMessage&&<p role="status">{metadataMessage}</p>}
 {book&&caption?<><header className="audiobook-hero audiobook-detail-heading"><BookCover book={caption} placement="detail"/><div>{!hosted && <p className="eyebrow">YOUR STORY · YOUR PLACE</p>}{caption.collection && <p className="eyebrow">{caption.collection}</p>}<h1 id="audiobook-book-heading" tabIndex={-1}>{caption.title}</h1><p>{caption.author||'Unknown author'}</p>
 {book.series&&<p><Link className="book-series-link" to={'/audiobooks?'+new URLSearchParams({view:'browse',q:'series:'+book.series})}>
  {book.series}{book.seriesPosition&&' · Book '+book.seriesPosition}
 </Link></p>}
 {book.narrator&&<p>Read by {book.narrator}</p>}
 {book.edition&&<p>{book.edition}</p>}
 {import.meta.env.MODE !== 'guest' && offlineBookPilot&&isOpen&&verified&&ownerProfile&&<BookDownloadAction key={ownerProfile+':'+id} bookId={id} profile={ownerProfile} />}{canEdit&&<div>{canEditFields&&<><button data-book-edit="book:title" onClick={()=>beginBookEdit({target:{kind:'book',bookId:id},field:'title',label:'Book title'})}>Edit book title</button><button data-book-edit="book:author" onClick={()=>beginBookEdit({target:{kind:'book',bookId:id},field:'author',label:'Book author'})}>Edit book author</button></>}{mayEditCredits&&<button data-book-edit="book:credits" onClick={()=>{if(!editing&&!matchPreview){setMetadataMessage('');setCreditEditor({bookId:id,profile:profileId});}}}>Edit book credits</button>}{mayMatch&&<button type="button" data-book-edit="book:match" onClick={()=>{if(!editing&&!creditEditor)setMatchPreview({bookId:id,profile:profileId,generation:captureMemberRequestGeneration()});}}>Match audiobook</button>}</div>}</div>
 {isOpen&&verified&&profileId&&book.id===id&&<BookDetailsPanel key={profileId+':'+id} book={book}/>}
 </header>
 <section className="audiobook-player" aria-label="Audiobook player">{hosted && chapterIndex >= 0 ? <div className="chapter-stepper">
  <button disabled={!previousChapter?.available || !previousChapter.mediaItemId} onClick={() => previousChapter && choose(previousChapter, 0, playing)}>Previous chapter</button>
  <span aria-live="polite">Chapter {chapterIndex + 1} of {book.chapters.length}</span>
  <button disabled={!nextChapter?.available || !nextChapter.mediaItemId} onClick={() => nextChapter && choose(nextChapter, 0, playing)}>Next chapter</button>
 </div> : <p className="eyebrow">NOW LISTENING</p>}<h2>{chapter?.title??'No chapters available'}</h2><p>{clock(position)}{duration!==null?` / ${clock(duration)}`:''}{book.progress?.completed?' · Finished':''}</p>
 <audio ref={audio} data-testid="audiobook-audio" data-audiobook-player preload="metadata" onLoadedMetadata={event=>{
  const element=event.currentTarget,item=currentChapter.current;if(!item)return;metadataReady.current=true;switching.current=false;const value=bounded(item,pendingPosition.current);element.currentTime=(item.startMs+value)/1000;currentPosition.current=value;setPosition(value);setReady(true);
  if(autoplay.current){autoplay.current=false;if(access.current)void element.play().catch(()=>setError('Playback could not continue automatically. Press Play to try again.'));}
 }} onPlay={()=>setPlaying(true)} onPlaying={event=>{if(isListeningSource(event.currentTarget))listening.current?.playing(event.currentTarget.currentTime);}} onSeeking={()=>listening.current?.seeking()} onPause={event=>{listening.current?.pause();setPlaying(false);const item=currentChapter.current;if(item&&metadataReady.current&&!stopping.current&&!switching.current&&!finished.current){const value=bounded(item,event.currentTarget.currentTime*1000-item.startMs);currentPosition.current=value;save(item.id,value,false);}}}
 onTimeUpdate={event=>{const item=currentChapter.current;if(!item||!metadataReady.current)return;if(isListeningSource(event.currentTarget))listening.current?.progress(event.currentTarget.currentTime,event.currentTarget.seeking,event.currentTarget.playbackRate);const value=bounded(item,event.currentTarget.currentTime*1000-item.startMs);currentPosition.current=value;setPosition(value);if(Math.abs(value-lastSaved.current)>=5000)save(item.id,value,false);if(item.endMs!==null&&event.currentTarget.currentTime*1000>=item.endMs)finish(item);}}
 onEnded={()=>{listening.current?.pause();const item=currentChapter.current;if(item)finish(item);}} onError={audioFailure} />
 <div className="audiobook-player-actions book-transport"><button className="book-play" disabled={!ready} onClick={()=>void toggle()}>{playing?'Pause audiobook':'Play audiobook'}</button><button disabled={!ready} onClick={()=>seek(position-15000)}>Back 15 seconds</button><button disabled={!ready} onClick={()=>seek(position+15000)}>Forward 15 seconds</button>{canConvert&&<button onClick={()=>void convertAudio(true)}>{format==='mp3'?'Retry MP3 conversion':'Try MP3 conversion'}</button>}</div>
 <div className="audiobook-player-actions"><label>Playback speed<select aria-label="Audiobook playback speed" value={speed} onChange={event=>{const value=Number(event.target.value);setSpeed(value);if(audio.current)audio.current.playbackRate=value;}}><option value="0.75">0.75×</option><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select></label><label>Sleep timer<select aria-label="Audiobook sleep timer" value={sleepMinutes} onChange={event=>setSleepMinutes(Number(event.target.value))}><option value="0">Off</option><option value="15">15 minutes</option><option value="30">30 minutes</option><option value="60">1 hour</option></select></label></div>
 {canConvert&&<p>Conversion is optional and may be unavailable for large books.</p>}
 <label className="audiobook-position">Chapter position<input type="range" min="0" max={max} step="0.1" value={Math.min(position/1000,max)} onChange={event=>seek(Number(event.target.value)*1000)} /></label>
 {hosted && <div className="chapter-bookmark">{bookmarkForm}<a href="#bookmarks">Your bookmarks</a></div>}
 </section>
 <section className="audiobook-chapters" aria-label="Chapters">
  <h2>Chapters</h2>
  {book.chapters.length>chapterLimit&&<p>Showing the first {chapterLimit} of {book.chapters.length} chapters{selectedOutside?'; your current chapter is also shown':''}.</p>}
  <ol ref={chapterList}>
   {[...visibleChapters,...(selectedOutside?[selectedOutside]:[])].map(item=>{
    const unavailable=!item.available||!item.mediaItemId,current=item.id===selected;
    return <li key={item.id} data-chapter-row={item.id}>
     <span data-chapter-label tabIndex={unavailable?-1:undefined}>{item.title}{unavailable?' · Unavailable':''}{selectedOutside?.id===item.id?' · Current chapter':''}</span>
     <button data-chapter-listen disabled={unavailable} aria-current={current?'true':undefined} aria-label={'Listen to '+item.title} onClick={()=>choose(item,0,false)}>{current?'Selected':'Listen'}</button>
     {canEditFields&&<button data-book-edit={'chapter:'+item.id} aria-label={'Edit title for '+item.title} onClick={()=>beginBookEdit({target:{kind:'chapter',bookId:id,chapterId:item.id},field:'title',label:'Chapter title'})}>Edit title</button>}
    </li>;
   })}
  </ol>
  {book.chapters.length>chapterLimit&&<button type="button" onClick={revealMoreChapters}>Show more chapters</button>}
 </section>
 {import.meta.env.MODE !== 'guest' && showMatch&&<MatchAudiobookPreview key={profileId+':'+id} bookId={id} profileId={profileId} onClose={closeMatchPreview}/>}
 {import.meta.env.MODE !== 'guest' && showCreditsEditor&&<EditBookCredits key={profileId+':'+id} bookId={id} profileId={profileId} onClose={closeCreditsEditor} onSaved={creditsSaved}/>}
 {import.meta.env.MODE !== 'guest' && editing&&editingCurrent&&<EditMetadataField key={`${profileId}:${JSON.stringify(editing.target)}:${editing.field}`} {...editing} {...(editing.bookFieldVersion===1?{bookFieldVersion:1 as const}:{bookFieldVersion:undefined})} profileId={profileId} onClose={()=>{
  metadataFocus.current=editing.target.kind==='chapter'?`chapter:${editing.target.chapterId}`:`book:${editing.field}`;
  setEditing(null);
 }} onSaved={metadataSaved} />}
 <section id="bookmarks" className="audiobook-bookmarks" aria-label="Bookmarks"><h2>Your bookmarks</h2><p>Bookmarks are private to your account.</p>{!hosted && bookmarkForm}
 {bookmarkRead==='loading'?<p role="status">Loading bookmarks…</p>:bookmarkRead==='unavailable'?<div><p role="alert">Bookmarks are temporarily unavailable.</p><button type="button" onClick={retryBookmarks}>Retry bookmarks</button></div>:bookmarks.length===0?<p>No bookmarks yet.</p>:<ol>{bookmarks.map((item,index)=>{const target=book.chapters.find(value=>value.id===item.chapterId);return <li key={item.id}><span>{item.label||'Bookmark'} · {target?.title??'Unavailable chapter'} · {clock(item.positionMs)}</span><div><button disabled={!target?.available||bookmarkBusy} aria-label={`Go to ${item.label||'bookmark'}`} onClick={()=>{if(target)choose(target,item.positionMs,playing);}}>Go to</button><button disabled={bookmarkBusy||index===0} aria-label={`Move ${item.label||'bookmark'} up`} onClick={()=>void reorderBookmark(index,-1)}>↑</button><button disabled={bookmarkBusy||index===bookmarks.length-1} aria-label={`Move ${item.label||'bookmark'} down`} onClick={()=>void reorderBookmark(index,1)}>↓</button><button disabled={bookmarkBusy} aria-label={`Delete ${item.label||'bookmark'}`} onClick={()=>void deleteBookmark(item)}>Delete</button></div></li>;})}</ol>}
 </section></>:!error&&<p role="status">Loading audiobook…</p>}</section>;
}
