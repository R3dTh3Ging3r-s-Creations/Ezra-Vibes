import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePlayback } from '../music/PlaybackProvider';
import { clearListeningHistory, listeningSettingsChannel, loadListeningHistory, loadListeningSettings, notifyListeningSettings, saveListeningSettings, type HistoryPage, type SettingsNotification } from './listening-api';
import './listening-history.css';
import type { ListeningSettings } from './music-listening-tracker';

export function ListeningHistoryPage(){
 const profile=usePlayback().memberAccess?.session?.profileId;
 const [settings,setSettings]=useState<ListeningSettings|null>(null),[page,setPage]=useState<HistoryPage|null>(null);
 const [cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[confirmClear,setConfirmClear]=useState(false);
 const [readRetry,setReadRetry]=useState(0),[readFailed,setReadFailed]=useState(false);
 const retryButton=useRef<HTMLButtonElement>(null),recentHeading=useRef<HTMLHeadingElement>(null),focusAfterRetry=useRef(false);
 useEffect(()=>{
  if(!focusAfterRetry.current)return;
  if(readFailed){focusAfterRetry.current=false;retryButton.current?.focus();}
  else if(page){focusAfterRetry.current=false;recentHeading.current?.focus();}
 },[readFailed,page]);
 const clearTrigger=useRef<HTMLButtonElement>(null),cancelClear=useRef<HTMLButtonElement>(null);
 const restoreClearFocus=useRef(false);
 useEffect(()=>{
  if(confirmClear&&!busy&&restoreClearFocus.current){restoreClearFocus.current=false;cancelClear.current?.focus();}
  else if(restoreClearFocus.current&&!busy){restoreClearFocus.current=false;clearTrigger.current?.focus();}
 },[confirmClear,busy]);
 const version=useRef(0);
 const settingsRef=useRef<ListeningSettings|null>(null);
 useEffect(()=>{
  if(!profile)return;
  const current=++version.current;setPage(null);setError('');setReadFailed(false);
  void Promise.all([loadListeningSettings(profile),loadListeningHistory(profile,cursor)]).then(([nextSettings,nextPage])=>{
   if(current===version.current){settingsRef.current=nextSettings;setSettings(nextSettings);setPage(nextPage);}
  }).catch(reason=>{if(current===version.current){setError((reason as Error).message);setReadFailed(true);}});
  return()=>{version.current++;};
 },[profile,cursor,readRetry]);
 useEffect(()=>{
  if(!profile)return;
  let live=true,requestVersion=0;
  const sync=()=>{
   const request=++requestVersion;
   void loadListeningSettings(profile).then(next=>{
    if(!live||request!==requestVersion)return;
    const previous=settingsRef.current;
    if(previous&&next.generation<previous.generation)return;
    settingsRef.current=next;setSettings(next);
    if(previous&&next.generation===previous.generation)return;
    const current=++version.current;setBusy(false);setConfirmClear(false);setPage(null);setError('');setReadFailed(false);
    void loadListeningHistory(profile,cursor).then(value=>{if(live&&current===version.current)setPage(value);}).catch(reason=>{if(live&&current===version.current)setError((reason as Error).message);});
   }).catch(()=>{if(live&&request===requestVersion){setSettings(null);setError('Could not refresh listening privacy settings. Reopen this page to try again.');}});
  };
  const receive=(value:unknown)=>{if(value&&typeof value==='object'&&(value as SettingsNotification).profile===profile)sync();};
  const local=(event:Event)=>{if(event instanceof CustomEvent)receive(event.detail);};
  window.addEventListener(listeningSettingsChannel,local);window.addEventListener('focus',sync);
  let channel:BroadcastChannel|null=null;
  try{channel=new BroadcastChannel(listeningSettingsChannel);channel.onmessage=event=>receive(event.data);}catch{/* Focus refresh remains available. */}
  return()=>{live=false;requestVersion++;window.removeEventListener(listeningSettingsChannel,local);window.removeEventListener('focus',sync);channel?.close();};
 },[profile,cursor]);
 async function change(action:'pause'|'resume'|'clear'|'remove',eventId?:string){
  if(!profile||!settings||busy)return;
  const current=++version.current;setBusy(true);setError('');setReadFailed(false);
  try{
   const updated=action==='pause'||action==='resume'
    ?await saveListeningSettings(profile,{enabled:action==='resume',generation:settings.generation})
    :await clearListeningHistory(profile,action==='remove'?eventId:undefined);
   if(current!==version.current)return;
   settingsRef.current=updated;setSettings(updated);setConfirmClear(false);
   if(action==='clear')setPage({items:[],nextCursor:null});
   else if(action==='remove'&&eventId)setPage(old=>old?{...old,items:old.items.filter(item=>item.id!==eventId)}:old);
   notifyListeningSettings(profile,updated);
   const next=await loadListeningHistory(profile);
   if(current!==version.current)return;
   setPage(next);setCursor(undefined);setBack([]);setConfirmClear(false);
  }catch(reason){if(current===version.current)setError((reason as Error).message);}
  finally{if(current===version.current)setBusy(false);}
 }
 return <section className="listening-history">
  <Link to="/music">Back to music</Link>
  <header>
   <h1>Your listening history</h1>
   <p>Only your profile can see this history. Music and audiobooks are recorded after at least 10 seconds of actual playback. Podcasts are not included yet.</p>
   <p>History is shown for 90 days. Expired records are removed periodically while the server is running.</p>
  </header>
  {error&&<p role="alert" className="history-error">{error}</p>}
  {error&&readFailed&&<div className="history-actions"><button ref={retryButton} disabled={busy} onClick={()=>{
   focusAfterRetry.current=true;setReadFailed(false);setError('');setReadRetry(next=>next+1);
  }}>Retry loading history</button></div>}
  {settings&&<section className="history-panel" aria-labelledby="history-settings-title">
   <h2 id="history-settings-title">History settings</h2>
   <p className="history-recording" role="status">{settings.enabled?'Recording is on.':'Recording is paused.'}</p>
   <p>Pausing stops new entries. It doesn’t remove anything already saved.</p>
   {settings.storedEvents!==undefined&&settings.maxEvents!==undefined&&<p>{settings.storedEvents.toLocaleString()} of {settings.maxEvents.toLocaleString()} history entries used. If history fills, remove entries to record more.</p>}
   <div className="history-actions">
    <button disabled={busy} onClick={()=>void change(settings.enabled?'pause':'resume')}>{settings.enabled?'Pause listening history':'Resume listening history'}</button>
    {!confirmClear&&<button ref={clearTrigger} disabled={busy} onClick={()=>{restoreClearFocus.current=true;setConfirmClear(true);}}>Clear listening history</button>}
   </div>
   {confirmClear&&<section className="history-confirmation" aria-labelledby="history-confirm-title" onKeyDown={event=>{if(event.key==='Escape'&&!busy){event.stopPropagation();restoreClearFocus.current=true;setConfirmClear(false);}}}>
    <h3 id="history-confirm-title">Delete all your listening history?</h3>
    <p>This can’t be undone. It won’t change whether recording is on or paused.</p>
    <div className="history-actions">
     <button ref={cancelClear} disabled={busy} aria-describedby="history-confirm-title" onClick={()=>{restoreClearFocus.current=true;setConfirmClear(false);}}>Cancel</button>
     <button disabled={busy} onClick={()=>{restoreClearFocus.current=true;void change('clear');}}>Yes, clear history</button>
    </div>
   </section>}
  </section>}
  {!page&&!error&&<p role="status">Loading history…</p>}
  {page&&<section className="history-panel" aria-labelledby="history-recent-title">
   <h2 id="history-recent-title" ref={recentHeading} tabIndex={-1}>Recent listening</h2>
   {!page.items.length?<div><p>No listening recorded yet.</p>{settings&&!settings.enabled?'Resume recording to save future listening.':settings?'Music and audiobook entries will appear here as you listen.':''}</div>:<ol className="history-entries">{page.items.map(item=><li key={item.id}>
    <div className="history-entry">
     <strong>{item.title}</strong>
     <span>{item.kind==='audiobook'?'Audiobook':'Music'} · <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>{item.musicCompleted?' · Finished':item.musicSkipped?' · Skipped':''}</span>
    </div>
    <button disabled={busy} aria-label={`Remove ${item.title} from listening history`} onClick={()=>void change('remove',item.id)}>Remove</button>
   </li>)}</ol>}
   <nav className="history-actions" aria-label="History pages"><button disabled={busy||!back.length} onClick={()=>{setCursor(back.at(-1));setBack(old=>old.slice(0,-1));}}>Previous</button><button disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){setBack(old=>[...old,cursor]);setCursor(page.nextCursor);}}}>Next</button></nav>
  </section>}
 </section>;
}
