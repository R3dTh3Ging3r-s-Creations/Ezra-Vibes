import {libraryStationName} from './library-station';
import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {useNavigate} from 'react-router-dom';
import {profileMusicRequest,readStationFilterCapability,type StationFilter,type StationFilterCapability,type StationFilterPreview,type StationSeed,type StationSession,type PlaylistSummary,type ArtistSummary} from './music-api';
import './saved-stations.css';
import {RuleFields,RulePreview} from './StationStart';
import {ArtistPicker} from './ArtistPicker';
import type {SavedStationKind,SavedStationsCapability} from '../api/auth/session';
type StationKind=SavedStationKind|'filter';
type SavedStation={id:string;name:string;origin:'created'|'favorite';seed:StationSeed};
const moods=['calm','energetic','focused','melancholy','romantic','upbeat','unclassified'];
const base='/api/music/saved-stations';
// Compare the rule's meaning before deciding whether an edit needs a new seed.
const normalizedGenre=(value:string)=>value.normalize('NFKC').toLowerCase().replace(/\p{P}+/gu,' ').replace(/\s+/g,' ').trim();
const ruleKey=(filter:StationFilter)=>JSON.stringify({decades:[...new Set(filter.decades)].sort((a,b)=>a-b),genres:[...new Set(filter.genres.map(normalizedGenre).filter(Boolean))].sort()});
type Launch = { busy: boolean; saveRevision:number; buildFilter:(name:string)=>void; start: (seed: StationSeed, savedId: string) => Promise<void> };
export function SavedStations({profileId,contract,launch}:{profileId:string;contract?:SavedStationsCapability;launch?:Launch}){
 return contract&&profileId?<Shelf key={profileId+':'+contract.seedKinds.join(',')} profileId={profileId} kinds={contract.seedKinds} launch={launch}/>:<section aria-label="Saved stations"><h3>Saved stations</h3><p>Saved stations are not available here yet.</p></section>;
}
function Shelf({profileId,kinds,launch}:{profileId:string;kinds:readonly SavedStationKind[];launch?:Launch}){
 const navigate=useNavigate(), life=useRef<AbortController|null>(null), pending=useRef(false), heading=useRef<HTMLHeadingElement>(null), newButton=useRef<HTMLButtonElement>(null), input=useRef<HTMLInputElement>(null);
 const [items,setItems]=useState<SavedStation[]|null>(null),[loadError,failLoad]=useState(false),[revision,retry]=useState(0),[busy,setBusy]=useState(false),[message,announce]=useState(''),[error,fail]=useState(''),[editing,edit]=useState(false),[name,label]=useState(''),[choiceId,choose]=useState(''),[kind,setKind]=useState<StationKind|''>(''),[artist,setArtist]=useState<ArtistSummary|null>(null);
 const [playlists,setPlaylists]=useState<PlaylistSummary[]>([]),[playlistStatus,setPlaylistStatus]=useState<'loading'|'failed'|'ready'>('loading'),[playlistRetry,refreshPlaylists]=useState(0);
 const [cap,setCap]=useState<StationFilterCapability|null>(null),[filter,setFilter]=useState<StationFilter>({decades:[],genres:[]}),[preview,setPreview]=useState<StationFilterPreview|null>(null),[editingId,setEditingId]=useState<string|null>(null),[originalSeed,setOriginalSeed]=useState<StationSeed|null>(null);
 const availableKinds:readonly StationKind[]=cap||launch?[...kinds,'filter']:kinds;
 useEffect(()=>{if(import.meta.env.MODE==='guest')return;const owner=new AbortController();void readStationFilterCapability(profileId,owner.signal).then(value=>{if(!owner.signal.aborted)setCap(value);}).catch(()=>{});return()=>owner.abort();},[profileId]);
 const emptyRule=kind==='filter'&&!filter.decades.length&&!filter.genres.some(genre=>normalizedGenre(genre));
 const changedRule=originalSeed?.kind==='filter'&&ruleKey(originalSeed.filter)!==ruleKey(filter);
 const seed:StationSeed|undefined=kind==='filter'&&launch&&originalSeed?.kind==='filter'?originalSeed:kind==='filter'&&cap&&!emptyRule?{kind:'filter',version:1,filter}:kind==='artist'&&artist?{kind,artistId:artist.id}:kind==='mood'&&moods.includes(choiceId)?{kind,moodKey:choiceId}:kind==='playlist'&&playlists.some(item=>item.id===choiceId)?{kind,playlistId:choiceId}:undefined;
 function request<T>(path:string,owner:AbortController,method='GET',body?:unknown){
  return profileMusicRequest<T>(profileId,path,{method,body:body===undefined?undefined:JSON.stringify(body),signal:owner.signal},()=>!owner.signal.aborted);
 }
 useLayoutEffect(()=>{const owner=new AbortController();life.current=owner;return()=>{owner.abort();life.current=null;};},[]);
 useEffect(()=>{const owner=new AbortController();failLoad(false);void request<{items:SavedStation[]}>(base,owner).then(({items})=>{if(!owner.signal.aborted)setItems(items);}).catch(()=>{if(!owner.signal.aborted)failLoad(true);});return()=>owner.abort();},[profileId,revision,launch?.saveRevision]);
 useEffect(()=>{if(editing)input.current?.focus();},[editing]);
 useEffect(()=>{
  if(!editing||kind!=='playlist')return;
  const owner=new AbortController();setPlaylistStatus('loading');setPlaylists([]);
  void profileMusicRequest<PlaylistSummary[]>(profileId,'/api/music/playlists',{signal:owner.signal},()=>!owner.signal.aborted)
   .then(value=>{if(!owner.signal.aborted){setPlaylists(value);setPlaylistStatus('ready');}})
   .catch(()=>{if(!owner.signal.aborted)setPlaylistStatus('failed');});
  return ()=>owner.abort();
 },[profileId,editing,kind,playlistRetry]);
 useEffect(()=>{if(!editing&&items!==null&&newButton.current?.dataset.restore==='yes'){delete newButton.current.dataset.restore;newButton.current.focus();}},[editing,busy,items]);
 function close(){setEditingId(null);setOriginalSeed(null);setFilter({decades:[],genres:[]});setPreview(null);if(newButton.current)newButton.current.dataset.restore='yes';edit(false);label('');changeKind('');}
 async function action(run:(owner:AbortController)=>Promise<void>){
  const owner=life.current;if(!owner||pending.current)return;
  pending.current=true;setBusy(true);fail('');announce('');
  try{await run(owner);}catch{if(!owner.signal.aborted)fail('That action did not finish. Try again.');}
  finally{if(!owner.signal.aborted){pending.current=false;setBusy(false);}}
 }
 function changeKind(next:StationKind|''){
  if(launch&&next==='filter'){close();launch.buildFilter(name);return;}
  setKind(next);choose('');setArtist(null);setPreview(null);}
 function create(event:FormEvent){
  event.preventDefault();if((kind==='filter'&&!seed)||(!seed&&!editingId)||!name.trim())return;
  void action(async owner=>{const item=await request<SavedStation>(editingId?base+'/'+encodeURIComponent(editingId):base,owner,editingId?'PATCH':'POST',editingId?{name:name.trim(),...(kind==='filter'&&changedRule?{seed}:{})}:{name:name.trim(),origin:'created',seed});
   if(owner.signal.aborted)return;
   setItems(list=>[item,...(list??[]).filter(row=>row.id!==item.id)]);announce(editingId?'Station updated.':item.origin==='favorite'?'Already saved under Favorites.':'Station saved.');close();
  });
 }
 return <section aria-labelledby="saved-stations-heading" className="saved-stations">
  <header><h3 id="saved-stations-heading" ref={heading} tabIndex={-1}>Saved stations</h3><button ref={newButton} type="button" className="saved-stations-secondary" onClick={()=>edit(true)} disabled={!items||loadError||!kinds.length||editing||busy}>New station</button></header>
  {items===null&&!loadError&&<p role="status">Loading saved stations…</p>}
  {loadError&&<p role="alert">Saved stations could not load. <button type="button" onClick={()=>retry(value=>value+1)}>Retry</button></p>}
  {items?.length===0&&!loadError&&<p>No saved stations yet. Stations you create or favorite will appear here.</p>}
  {editing&&<form onSubmit={create}>
   <label>Station name<input ref={input} value={name} maxLength={80} required onChange={event=>label(event.target.value)}/></label>
   <label>Station source<select disabled={!!editingId||busy} required value={kind} onChange={event=>changeKind(availableKinds.find(item=>item===event.target.value)??'')}><option value="">Choose a source</option>{availableKinds.map(item=><option key={item} value={item}>{item==='playlist'?'Your playlist':item==='artist'?'Artist':item==='filter'?(launch?'Genre':'Era and genre rule'):'Mood'}</option>)}</select></label>
   {kind==='filter'&&launch&&<p>{libraryStationName(filter)} · Create a new station to change these filters.</p>}
   {kind==='filter'&&!launch&&<><RuleFields filter={filter} disabled={busy} onChange={value=>{setFilter(value);setPreview(null);}}/><button type="button" disabled={busy||!seed} onClick={()=>void action(async owner=>{const page=await request<StationFilterPreview>('/api/music/station-filters/preview',owner,'POST',{filter});if(!owner.signal.aborted)setPreview(page);})}>Preview rule</button>{preview&&<RulePreview preview={preview}/>}</>}
   {editingId&&emptyRule&&<p role="alert">Choose at least one era or genre before saving.</p>}
   {!launch&&originalSeed?.kind==='filter'&&originalSeed.preset&&changedRule&&!emptyRule&&<p>Changing these filters saves a custom rule with separate feedback. The original Pick keeps its feedback.</p>}
   {!editingId&&kind==='artist'&&<ArtistPicker selected={artist} onSelect={setArtist}/>}
   {!editingId&&kind==='mood'&&<label>Mood<select required value={choiceId} onChange={event=>choose(event.target.value)}><option value="">Choose a mood</option>{moods.map(item=><option key={item}>{item}</option>)}</select></label>}
   {!editingId&&kind==='playlist'&&<><label>Playlist<select disabled={playlistStatus!=='ready'} required value={choiceId} onChange={event=>choose(event.target.value)}><option value="">{playlistStatus==='loading'?'Loading your playlists…':playlists.length?'Choose a playlist':'No playlists available'}</option>{playlists.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>{playlistStatus==='failed'&&<p role="alert">Playlists could not load. <button type="button" onClick={()=>refreshPlaylists(value=>value+1)}>Retry playlists</button></p>}</>}
   <div><button type="submit" disabled={busy||!name.trim()||(kind==='filter'&&!seed)||(!seed&&!editingId)}>{editingId?'Save changes':'Save station'}</button> <button type="button" disabled={busy} onClick={close}>Cancel</button></div>
  </form>}
  {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
  {(['created','favorite'] as const).map(origin=>{
   const rows=items?.filter(row=>row.origin===origin)??[];if(!rows.length)return null;
   return <section key={origin} aria-label={origin==='created'?'Created by you':'Favorites'}>
    <h4>{origin==='created'?'Created by you':'Favorites'}</h4>
    <ul>{rows.map(item=><li key={item.id}>{import.meta.env.MODE==='guest' ? <span><strong>{item.name}</strong><small>{item.seed.kind==='filter'?libraryStationName(item.seed.filter):item.seed.kind==='mood'?item.seed.moodKey+' station':item.seed.kind+' station'}</small></span> : <span>{item.name}</span>}<div>
     <button type="button" aria-label={`Start station ${item.name}`} disabled={busy||launch?.busy||(item.seed.kind==='filter'&&!launch&&!cap)} onClick={()=>launch ? void launch.start(item.seed,item.id) : void action(async owner=>{
      const session=await request<StationSession>(`${base}/${encodeURIComponent(item.id)}/start`,owner,'POST',{});
      if(!owner.signal.aborted)navigate(`/music/stations/${encodeURIComponent(session.id)}`);
     })}>{import.meta.env.MODE==='guest'?'Play':'Start station'}</button>
     <button type="button" aria-label={`Edit saved station ${item.name}`} disabled={busy||editing||(item.seed.kind==='filter'&&!launch&&!cap)} onClick={()=>{setEditingId(item.id);setOriginalSeed(item.seed);label(item.name);setKind(item.seed.kind);if(item.seed.kind==='filter')setFilter(item.seed.filter);edit(true);}}>{launch&&item.seed.kind==='filter'?'Rename':'Edit'}</button>
     {item.seed.kind==='filter'&&!launch&&!cap&&<p>Rule stations are unavailable. This saved rule is retained.</p>}
     <button type="button" aria-label={`Remove saved station ${item.name}`} disabled={busy} onClick={()=>void action(async owner=>{
      const receipt=await request<{removed:true}>(`${base}/${encodeURIComponent(item.id)}`,owner,'DELETE');if(receipt.removed!==true)throw Error('Removal was not confirmed');
      if(!owner.signal.aborted){heading.current?.focus();setItems(list=>list?.filter(row=>row.id!==item.id)??null);announce('Saved station removed.');}
     })}>Remove</button>
    </div></li>)}</ul></section>;
  })}
 </section>;
}
