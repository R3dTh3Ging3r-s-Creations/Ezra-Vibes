import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { musicRequest,profileMusicRequest,readStationFilterCapability,type StationFilter,type StationFilterPreview,type StationFilterCapability,type FilterStationSeed, type ArtistSummary, type MusicLibrary, type PlaylistSummary, type StationSession } from './music-api';
import { ArtistPicker } from './ArtistPicker';
import { usePlayback } from './PlaybackProvider';
const moods = ['calm', 'energetic', 'focused', 'melancholy', 'romantic', 'upbeat', 'unclassified'];
export function StationStart({ playlists, loading, onError }: {
  artists?: MusicLibrary['artists']; playlists: PlaylistSummary[]; loading: boolean; onError: (message: string) => void;
}) {
  const navigate = useNavigate();
  const {memberAccess}=usePlayback(),profileId=memberAccess?.session?.profileId??'',profile=useRef(profileId),lifetime=useRef<AbortController|null>(null);profile.current=profileId;
  const [kind, setKind] = useState('mood'), [value, setValue] = useState('calm'), [busy, setBusy] = useState(false), [artist, setArtist] = useState<ArtistSummary | null>(null);
  useEffect(()=>{const controller=new AbortController();lifetime.current=controller;setBusy(false);return()=>controller.abort();},[profileId]);
  const options = kind === 'playlist' ? playlists.map(playlist => ({ value: playlist.id, label: playlist.name })) : moods.map(mood => ({ value: mood, label: mood[0]!.toUpperCase() + mood.slice(1) }));
  async function start(event: FormEvent, mood?: string) {
    event.preventDefault();const controller=lifetime.current,owner=profileId;if(!controller||controller.signal.aborted||!owner||busy)return;
    const current=()=>!controller.signal.aborted&&profile.current===owner;setBusy(true); onError('');
    const seed = mood ? { kind: 'mood', moodKey: mood } : kind === 'artist' ? { kind, artistId: artist?.id } : kind === 'playlist' ? { kind, playlistId: value } : { kind, moodKey: value };
    try { const session = await musicRequest<StationSession>('/api/music/stations', { method: 'POST',headers:{'X-Expected-Profile-Id':owner},signal:controller.signal, body: JSON.stringify({ seed }) },current);if(current())navigate(`/music/stations/${session.id}`); }
    catch (error) { if(current())onError((error as Error).message); } finally { if(current())setBusy(false); }
  }
  return <section aria-label="Start a station" className="music-station-start"><h2>Start a station</h2><p>Pick a mood, an artist, or a private playlist. Your thumbs shape what comes next.</p>
    <div className="mood-stations">{moods.map(mood => <button key={mood} disabled={busy} aria-label={`Start ${mood} station`} onClick={event => void start(event, mood)}><span>{mood[0]!.toUpperCase() + mood.slice(1)}</span><small>Start station</small></button>)}</div><form className="admin-form" onSubmit={event => void start(event)}>
      <label htmlFor="station-source">Station source</label><select id="station-source" value={kind} onChange={event => { const source = event.target.value; setKind(source); setValue(source === 'mood' ? 'calm' : playlists[0]?.id ?? ''); }}><option value="artist">Artist</option><option value="playlist">Your playlist</option><option value="mood">Mood</option></select>
      {kind === 'artist' ? <ArtistPicker selected={artist} onSelect={setArtist} /> : <><label htmlFor="station-seed">Station seed</label><select id="station-seed" value={value} onChange={event => setValue(event.target.value)}>{!options.length && <option value="">Create a playlist first</option>}{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></>}
      <button disabled={busy || (kind === 'artist' ? !artist : kind === 'playlist' ? loading || !options.some(option => option.value === value) : false)}>{busy ? 'Starting station…' : 'Start station'}</button>
    </form>
    {import.meta.env.MODE !== 'guest' && profileId && <RuleStationShelf key={profileId} profileId={profileId}/>}
  </section>;
}

export function RuleFields({filter,onChange,disabled=false}:{filter:StationFilter;onChange:(filter:StationFilter)=>void;disabled?:boolean}){
 const [genreText,setGenreText]=useState(filter.genres.join(', '));
 return <fieldset disabled={disabled} style={{minWidth:0,maxWidth:'100%'}}><legend>Private rule</legend>
  <label>Era<select multiple size={5} style={{maxWidth:'100%'}} value={filter.decades.map(String)} onChange={event=>onChange({...filter,decades:Array.from(event.target.selectedOptions,option=>Number(option.value))})}>
   {Array.from({length:30},(_,index)=>1800+index*10).map(decade=><option key={decade} value={decade}>{decade}s</option>)}
  </select></label>
  <label>Genres<input value={genreText} maxLength={970} placeholder="rock, pop" onChange={event=>{setGenreText(event.target.value);onChange({...filter,genres:event.target.value.split(',').map(value=>value.trim()).filter(Boolean)});}}/></label>
  <p>Choose one or more eras or genres. Eras use verified recording dates. Genres are alternatives; an era and genre must both match.</p>
 </fieldset>;
}
export function RulePreview({preview}:{preview:StationFilterPreview}){
 return <div aria-label="Rule preview"><p>{preview.coverage.eligible} verified recording dates; {preview.coverage.unknown} unknown recording dates; {preview.coverage.ambiguous} ambiguous. Coverage describes the published library.</p>
  {preview.items.length?<><ol>{preview.items.map(item=><li key={item.mediaItemId}>{item.title}</li>)}</ol>{preview.hasMore&&<p>Showing the first 25 matches.</p>}</>:<p>No approved tracks match this rule.</p>}
 </div>;
}
function RuleStationShelf({profileId}:{profileId:string}){
 const navigate=useNavigate(),life=useRef<AbortController|null>(null),generation=useRef(0);
 const [cap,setCap]=useState<StationFilterCapability|null>(null),[retry,setRetry]=useState(0),[unavailable,setUnavailable]=useState(false),[showPicks,setShowPicks]=useState(false),[selected,setSelected]=useState<FilterStationSeed|null>(null),[preview,setPreview]=useState<StationFilterPreview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{const controller=new AbortController();life.current=controller;void readStationFilterCapability(profileId,controller.signal).then(value=>{if(!controller.signal.aborted){setCap(value);setUnavailable(false);}}).catch(()=>{if(!controller.signal.aborted)setUnavailable(true);});return()=>{controller.abort();++generation.current;};},[profileId,retry]);
 async function choose(seed:FilterStationSeed){
  const owner=life.current;if(!owner||owner.signal.aborted)return;const version=++generation.current;
  setSelected(seed);setPreview(null);setError('');setBusy(true);
  try{const page=await profileMusicRequest<StationFilterPreview>(profileId,'/api/music/station-filters/preview',{method:'POST',body:JSON.stringify({filter:seed.filter}),signal:owner.signal},()=>!owner.signal.aborted&&generation.current===version);if(!owner.signal.aborted&&generation.current===version)setPreview(page);}
  catch(error){if(!owner.signal.aborted&&generation.current===version)setError(error instanceof Error?error.message:'Preview could not load.');}
  finally{if(!owner.signal.aborted&&generation.current===version)setBusy(false);}
 }
 async function start(){
  const owner=life.current;if(!owner||owner.signal.aborted||!selected||!preview?.items.length||busy)return;setBusy(true);setError('');const version=++generation.current;
  try{const session=await profileMusicRequest<StationSession>(profileId,'/api/music/stations',{method:'POST',body:JSON.stringify({seed:selected}),signal:owner.signal},()=>!owner.signal.aborted&&generation.current===version);if(!owner.signal.aborted&&generation.current===version)navigate('/music/stations/'+encodeURIComponent(session.id));}
  catch(error){if(!owner.signal.aborted&&generation.current===version)setError(error instanceof Error?error.message:'Station could not start.');}
  finally{if(!owner.signal.aborted&&generation.current===version)setBusy(false);}
 }
 return <section aria-label="Decades and Ezra Picks"><h3>Decades</h3>
  {unavailable&&!cap&&<p>Rule stations are unavailable here. <button type="button" onClick={()=>setRetry(value=>value+1)}>Retry rule stations</button></p>}
  {cap&&<><p>Calendar: {cap.timeZone} ({cap.timeZoneSource}). Selecting a shelf previews its rule.</p>
   {!cap.decades.length&&<p>No decades have verified recording dates yet.</p>}
   <div>{cap.decades.map(item=><button type="button" key={item.label} disabled={busy} onClick={()=>void choose(item.seed)}>Preview {item.label}</button>)}</div>
   <label><input type="checkbox" checked={showPicks} onChange={event=>setShowPicks(event.target.checked)}/> Show Ezra Picks</label>
   {showPicks&&<section aria-label="Ezra Picks"><h3>Ezra Picks</h3>{cap.picks.length?cap.picks.map(item=><button type="button" key={item.label} disabled={busy} onClick={()=>void choose(item.seed)}>Preview {item.label}</button>):<p>No Ezra Picks match the approved library today.</p>}</section>}
   {busy&&<p role="status">Loading rule…</p>}{preview&&<RulePreview preview={preview}/>}
   {selected&&<button type="button" disabled={busy||!preview?.items.length} onClick={()=>void start()}>Start selected rule</button>}
   {error&&<p role="alert">{error} {selected&&<button type="button" onClick={()=>void choose(selected)}>Retry preview</button>}</p>}
  </>}
 </section>;
}
