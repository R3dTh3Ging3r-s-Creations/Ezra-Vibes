import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {MemberRoute} from '../app/MemberRoute';
import {MemberDiscoveryRequests} from './MemberDiscoveryRequests';
import './discovery.css';
import {Link} from 'react-router-dom';
import {usePlayback} from '../music/PlaybackProvider';
import {listeningActivityChannel,listeningSettingsChannel} from '../listening/listening-api';
import {loadSuggestions,safeSuggestionLink,setSuggestionInterest,SuggestionAccessError,type MemberSuggestion,type Page,type SuggestionKind} from './suggestion-api';

export function SuggestionDiscoveryPage(){
 const {memberAccess}=usePlayback();
 const profile=memberAccess?.session?.profileId;
 const [privateVisitor,setPrivateVisitor]=useState<string|null>(null);
 // Keep this route-local choice outside the gate that unmounts private views
 // while access is being checked. A new or denied identity cannot inherit it.
 useLayoutEffect(()=>{
  if(memberAccess?.status==='denied'||(profile&&privateVisitor!==profile))setPrivateVisitor(null);
 },[memberAccess?.status,profile,privateVisitor]);
 return <MemberRoute><ProfileDiscovery key={profile} profile={profile} withoutHistory={!!profile&&privateVisitor===profile}
  setWithoutHistory={enabled=>setPrivateVisitor(enabled&&profile?profile:null)}/></MemberRoute>;
}
function ProfileDiscovery({profile,withoutHistory,setWithoutHistory}:{profile?:string;withoutHistory:boolean;setWithoutHistory:(value:boolean)=>void}){
 const [kind,setKind]=useState<SuggestionKind>('music'),[cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]),[revision,setRevision]=useState(0);
 const [categoryInput,setCategoryInput]=useState(''),[category,setCategory]=useState('');
 const [page,setPage]=useState<Page<MemberSuggestion>|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);const version=useRef(0);
 const [interestCheck,setInterestCheck]=useState<'checking'|'refreshed'|null>(null);
 useEffect(()=>{if(!profile)return;const current=++version.current;setError('');setPage(null);
  void loadSuggestions(profile,kind,cursor,category,withoutHistory).then(result=>{if(current===version.current){setPage(result);setInterestCheck(value=>value==='checking'?'refreshed':value);}}).catch(reason=>{if(current===version.current)setError((reason as Error).message);});
  return()=>{version.current++;};
 },[profile,kind,cursor,category,revision,withoutHistory]);
 useEffect(()=>{
  if(!profile||withoutHistory)return;
  const refresh=(value:unknown)=>{if(!value||typeof value!=='object')return;const data=value as {profileId?:unknown;profile?:unknown};if((data.profileId??data.profile)!==profile)return;setCursor(undefined);setBack([]);setRevision(old=>old+1);};
  const local=(event:Event)=>{if(event instanceof CustomEvent)refresh(event.detail);};
  window.addEventListener(listeningActivityChannel,local);window.addEventListener(listeningSettingsChannel,local);
  const channels:BroadcastChannel[]=[];
  try{for(const name of [listeningActivityChannel,listeningSettingsChannel]){const channel=new BroadcastChannel(name);channels.push(channel);channel.onmessage=event=>refresh(event.data);}}catch{/* Reopening or refreshing still loads the latest ranking. */}
  return()=>{window.removeEventListener(listeningActivityChannel,local);window.removeEventListener(listeningSettingsChannel,local);for(const channel of channels)channel.close();};
 },[profile,withoutHistory]);
 // Ranking reads can be superseded by filters or listening activity without
 // cancelling a save for this profile. Unmount invalidates the save separately.
 const pendingInterest=useRef<symbol|null>(null);
 useEffect(()=>()=>{pendingInterest.current=null;},[]);
 async function interest(item:MemberSuggestion){
  if(!profile||pendingInterest.current||interestCheck==='checking')return;
  const mutation=Symbol(),view=version.current;
  pendingInterest.current=mutation;setBusy(true);setError('');setInterestCheck(null);
  try{
   await setSuggestionInterest(profile,item.id,!item.interested);
   if(pendingInterest.current!==mutation)return;
   if(view===version.current){setBack([]);setCursor(undefined);}
   setRevision(value=>value+1);
  }
  catch(reason){
   if(pendingInterest.current!==mutation)return;
   if(reason instanceof SuggestionAccessError){setError(reason.message);return;}
   // Delivery can fail after the save committed. Read the same member's
   // current suggestions before exposing another interest action.
   version.current++;setPage(null);setInterestCheck('checking');setRevision(value=>value+1);
  }
  finally{if(pendingInterest.current===mutation){pendingInterest.current=null;setBusy(false);}}
 }
 return <section className="audio-discovery"><Link to="/music">Back to music</Link><h1>Discover more</h1>
  <p>These are ideas for your household to find and add. They are not playable until an administrator adds them. Your interest helps bring an idea closer for you and lets the administrator know you asked.</p>
  <p>Music and audiobook ideas can reflect recent listening in your profile. Pausing or clearing listening history removes those listening-based points.</p>
  {profile&&<MemberDiscoveryRequests key={profile} profile={profile}/>}
  <section className="discovery-suggestions" aria-labelledby="curated-discovery-heading"><h2 id="curated-discovery-heading">Curated suggestions</h2>
  <div className="discovery-ranking">
   <label><input type="checkbox" checked={withoutHistory} disabled={busy} onChange={event=>{version.current++;setPage(null);setError('');setWithoutHistory(event.target.checked);setCursor(undefined);setBack([]);}}/> Browse without listening history</label>
   <p>This only changes the order on this visit. Your saved history and marked interests stay as they are.</p>
  </div>
  <div className="discovery-filters"><label>Type of suggestion <select value={kind} onChange={event=>{setKind(event.target.value as SuggestionKind);setCursor(undefined);setBack([]);}}><option value="music">Music</option><option value="audiobook">Audiobooks</option><option value="podcast">Podcasts</option></select></label>
  <form onSubmit={event=>{event.preventDefault();setCategory(categoryInput.trim());setCursor(undefined);setBack([]);}}><label>Exact category <input maxLength={80} value={categoryInput} onChange={event=>setCategoryInput(event.target.value)}/></label><button>Filter category</button></form></div>
  {interestCheck&&<p role="status">{interestCheck==='refreshed'?'Suggestions refreshed. What’s shown is your saved interest.':error?'The save couldn’t be confirmed. Refresh suggestions to check.':'The save couldn’t be confirmed. Checking your current interests…'}</p>}
  {error&&<p role="alert">{error} <button onClick={()=>{setCursor(undefined);setBack([]);setRevision(value=>value+1);}}>Refresh suggestions</button></p>}{!page&&!error&&interestCheck!=='checking'&&<p role="status">Loading suggestions…</p>}
  {page&&<>{!page.items.length?<p>No suggestions in this category yet.</p>:<ul className="catalog-cards discovery-cards">{page.items.map(item=><li key={item.id}><h3>{item.title}</h3><p>{item.category} · {item.source}</p>{!withoutHistory&&item.listeningMatch&&<p>Matches your recent {item.kind==='audiobook'?'audiobook':'music'} listening</p>}{item.rationale&&<p>{item.rationale}</p>}
   {safeSuggestionLink(item.externalUrl)&&<p><a href={safeSuggestionLink(item.externalUrl)!} target="_blank" rel="noopener noreferrer">More about {item.title}</a></p>}
   <button disabled={busy} aria-pressed={item.interested} onClick={()=>void interest(item)}>{item.interested?'Remove interest':'I’m interested'}</button></li>)}</ul>}
   <nav aria-label="Suggestion pages"><button disabled={busy||!back.length} onClick={()=>{setCursor(back.at(-1));setBack(old=>old.slice(0,-1));}}>Previous</button>{' '}<button disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){setBack(old=>[...old,cursor]);setCursor(page.nextCursor);}}}>Next</button></nav></>}
  </section>
 </section>;
}
