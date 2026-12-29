import {Discovery} from './Discovery';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { profileMusicRequest, type PlaylistSummary, type TrackSummary } from './music-api';
import {usePlayback} from './PlaybackProvider';
import { StationHub, ContinueStation } from './StationHub';
import { StationStart } from './StationStart';
import {SavedStations} from "./SavedStations";
import {SavedPlaylistShelf} from './SavedPlaylistShelf';
import { CatalogBrowse } from './CatalogBrowse';
import './catalog.css';
import './music-hero.css';
export function LibraryPage({ onPlayTrack }: { onPlayTrack?: (track: TrackSummary) => void } = {}) {
  const session=usePlayback().memberAccess?.session,profileId=session?.profileId??'';
  const [params] = useSearchParams();
  const home = !params.has('view')&&!params.has('artistId')&&!params.has('albumId');
  const stationView=params.get('view')==='stations';
  const [loadError,setLoadError]=useState('');
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]), [loading, setLoading] = useState(true), [revision, setRevision] = useState(0);
  const [error, setError] = useState(''), [stationError, setStationError] = useState(''), [name, setName] = useState(''), [busy, setBusy] = useState(false);
  const [track, setTrack] = useState<TrackSummary | null>(null), [selected, setSelected] = useState(''), [addError, setAddError] = useState(''), [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null), returnFocus = useRef<HTMLElement | null>(null);
  const dialogGeneration = useRef(0);
  const selectedPlaylistId = playlists.some(playlist => playlist.id === selected) ? selected : playlists[0]?.id || '';
  useEffect(() => {
    if (!profileId) return;
    let active = true; const abort = new AbortController(); setLoading(true); setLoadError('');
    profileMusicRequest<PlaylistSummary[]>(profileId,'/api/music/playlists', { signal: abort.signal },()=>active)
      .then(value => { if (active) setPlaylists(value); })
      .catch(cause => { if (active) setLoadError(cause.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; abort.abort(); };
  }, [revision,profileId]);
  useEffect(() => { if (track) dialog.current?.showModal(); }, [track]);
  async function create(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { const playlist = await profileMusicRequest<PlaylistSummary>(profileId,'/api/music/playlists', { method: 'POST', body: JSON.stringify({ name }) }); setPlaylists(current => [playlist, ...current]); setName(''); }
    catch (cause) { setError((cause as Error).message); } finally { setBusy(false); }
  }
  function close() { ++dialogGeneration.current; dialog.current?.close(); setTrack(null); returnFocus.current?.focus(); }
  async function add(event: FormEvent) {
    event.preventDefault(); if (!track || !selectedPlaylistId) return; setBusy(true); setAddError('');
    const version = dialogGeneration.current;
    try { await profileMusicRequest(profileId,`/api/music/playlists/${selectedPlaylistId}/items`, { method: 'POST', body: JSON.stringify({ mediaItemId: track.id }) }); setNotice(`Added ${track.title} to playlist`); if (version === dialogGeneration.current) close(); }
    catch (cause) { if (version === dialogGeneration.current) setAddError((cause as Error).message); } finally { setBusy(false); }
  }
  const createForm=<>
   {error&&<p role="alert">{error}</p>}
   <form className="admin-form" onSubmit={event => void create(event)}>
    <label>New playlist name<input maxLength={200} value={name} onChange={event => setName(event.target.value)} required /></label>
    <button disabled={busy || !name.trim()}>Create playlist</button>
   </form>
  </>;
  const retryPlaylists=()=>setRevision(value=>value+1);
  const owned = <section aria-label="Your playlists"><h3>Your playlists</h3><p>{import.meta.env.MODE === 'guest' ? 'Private to your listening profile.' : 'Private to your Members account.'}</p>
    {loadError && <p role="alert">{loadError} <button type="button" onClick={retryPlaylists}>Retry playlists</button></p>}
    {createForm}
    {loading && <p role="status">Loading playlists…</p>}<ul className="catalog-cards">{playlists.map(playlist => <li key={playlist.id}><Link to={`/music/playlists/${playlist.id}`}>{playlist.name}</Link><small>Private playlist</small></li>)}</ul>
    {!loading && !playlists.length && <p>Create your first private playlist above.</p>}
  </section>;
  const stationControls=<>{stationError&&<p role="alert">{stationError}</p>}
    <StationStart playlists={playlists} loading={loading} onError={setStationError} /></>;
  const hosted = import.meta.env.MODE === 'guest';
  const homePlaylists=home&&profileId?<><SavedPlaylistShelf items={playlists} loading={loading} error={loadError}
    onRetry={retryPlaylists}>{createForm}</SavedPlaylistShelf>{hosted && <Discovery key={profileId} profileId={profileId}/>}</>:null;
  if (hosted && stationView) return <StationHub key={profileId} profileId={profileId} playlists={playlists}
    loading={loading} playlistError={loadError} retry={retryPlaylists} />;
  return <section className="music-home">{(!hosted || home) && <header className="music-welcome"><h1>Good music for real life.</h1><p>Your shared collection. Your own listening space.</p><div className="music-hero-links"><Link to="/music/history">Your listening history</Link>{import.meta.env.MODE !== 'guest' && <Link to="/music/discovery">Discover more</Link>}{hosted && <Link to="/music?view=stations">Explore stations</Link>}</div></header>}
    {!hosted && !stationView && stationControls}
    {hosted && home && <ContinueStation key={profileId} profileId={profileId} />}
    <div role="status">{notice}</div>
    <CatalogBrowse playlists={owned} homePlaylists={homePlaylists} stations={stationView?<SavedStations profileId={profileId} contract={session?.savedStations}/>:undefined} onPlay={onPlayTrack} onAdd={value => { ++dialogGeneration.current; returnFocus.current = document.activeElement as HTMLElement; setSelected(playlists[0]?.id || ''); setAddError(''); setTrack(value); }} />
    {!hosted && !home && !stationView && params.get('view') !== 'playlists' && owned}
    <dialog ref={dialog} aria-labelledby="add-track-title" onCancel={close}><h2 id="add-track-title">Add {track?.title} to playlist</h2><p>Your private playlists</p>
      {loading && <p role="status">Loading your playlists…</p>}
      <form onSubmit={event => void add(event)}><label>Choose your playlist<select value={selectedPlaylistId} disabled={loading || busy} onChange={event => setSelected(event.target.value)}>{!playlists.length && <option value="">{loading ? 'Loading playlists…' : 'Create a playlist first'}</option>}{playlists.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</select></label>
        {addError && <p role="alert">{addError}</p>}<div className="admin-actions"><button disabled={busy || loading || !selectedPlaylistId}>Add song</button><button type="button" onClick={close}>Cancel</button></div>
      </form>
    </dialog>
  </section>;
}
