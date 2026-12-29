import {Discovery} from './Discovery';
import { useEffect, useRef, useState } from 'react';
import { useStationStart } from './useStationStart';
import { GenreDecade } from './GenreDecade';
import { Link, useSearchParams } from 'react-router-dom';
import { profileMusicRequest, type ArtistSummary, type PlaylistSummary, type StationSeed, type StationSession } from './music-api';
import { usePlayback } from './PlaybackProvider';
import { usePlaybackSourceIdentity } from './playback-source-identity';
import { ArtistPicker } from './ArtistPicker';
import { ArtistCatalogCard } from './ArtistCatalogCard';
import { SavedStations } from './SavedStations';
import { Artwork } from './Artwork';
import { Icon } from './Icon';

const moods = ['Calm', 'Energetic', 'Focused', 'Romantic', 'Upbeat', 'Melancholy'];
const sources = ['Mood', 'Genre', 'Artist', 'Playlist'] as const;

export function ArtistStationAction({ artist, profileId }: { artist: ArtistSummary; profileId: string }) {
  const { start, busy, error } = useStationStart(profileId);
  return <div className="artist-station-action">
    <button disabled={busy} onClick={() => void start({ kind: 'artist', artistId: artist.id })}>
      <Icon name="station" />{busy ? 'Starting…' : 'Play artist station'}
    </button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

// Reading the last station must never claim the audio element while browsing.
export function ContinueStation({ profileId }: { profileId: string }) {
  const { session, memberAccess } = usePlayback();
  const [recent, setRecent] = useState<StationSession | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!profileId || session) return;
    const controller = new AbortController();
    setRecent(null);
    setFailed(false);
    void profileMusicRequest<StationSession | null>(profileId, '/api/music/stations/current',
      { signal: controller.signal }, () => !controller.signal.aborted)
      .then(value => { if (!controller.signal.aborted) setRecent(value); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [profileId, session?.id, attempt]);
  const current = session ?? recent;
  const source = usePlaybackSourceIdentity(current ? { kind: 'station', sessionId: current.id } : null, current, memberAccess);
  if (!session && failed) return <p role="status">Last station unavailable. <button onClick={() => setAttempt(n => n + 1)}>Retry</button></p>;
  if (!current) return null;
  const track = current.current;
  return <Link className="resume-station" to={'/music/stations/' + encodeURIComponent(current.id)}>
    {track ? <Artwork title={track.title} src={'/api/media/' + encodeURIComponent(track.mediaItemId) + '/artwork'} /> : <Icon name="station" />}
    <span><strong>{source?.title ?? 'Last station'}</strong>
      <small>{track ? [track.title, track.artist].filter(Boolean).join(' · ') : 'Review excluded songs'}</small>
    </span>
    <b>{session ? 'Open player' : 'Open station'}</b>
  </Link>;
}

// Offer stations from the current listener's catalog, four artists at a time.
function DailyArtists({ profileId, start, busy }: { profileId: string; start: (seed: StationSeed) => void; busy: boolean }) {
  const [cursor, setCursor] = useState('');
  const [next, setNext] = useState<string | null>(null);
  const [artists, setArtists] = useState<ArtistSummary[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const params = new URLSearchParams({limit:'4'});
    if (cursor) params.set('cursor',cursor);
    void profileMusicRequest<{items: ArtistSummary[]; nextCursor: string | null}>(
      profileId, '/api/music/artists?' + params, {signal:controller.signal}
    ).then(page => {
      if (controller.signal.aborted) return;
      setArtists(page.items);
      setNext(page.nextCursor);
    }).catch(() => {
      if (!controller.signal.aborted) setArtists([]);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [cursor, profileId]);
  if (!artists.length && !loading) return null;
  return <section className="daily-artists" aria-label="Artist stations">
    <header><h2>Artist stations</h2>{(next || cursor) && <button disabled={loading || busy} onClick={() => setCursor(next ?? '')}>More artists</button>}</header>
    {loading && <p role="status">Finding artists…</p>}
    <ul className="catalog-album-grid catalog-artist-grid">{artists.map(artist =>
      <ArtistCatalogCard key={artist.id} artist={artist} profileId={profileId} disabled={loading || busy}
        playStation={() => start({ kind: 'artist', artistId: artist.id })} />)}</ul>
  </section>;
}

export function StationHub({ profileId, playlists, loading, playlistError, retry }: {
  profileId: string; playlists: PlaylistSummary[]; loading: boolean; playlistError: string; retry: () => void;
}) {
  const { memberAccess } = usePlayback();
  const [params,setParams]=useSearchParams();
  const [tab,setTab]=useState<typeof sources[number]>('Mood');
  const [saveRevision,setSaveRevision]=useState(0);
  const [initialName,setInitialName]=useState('');
  const source=params.get('source')==='filters'?'Genre':tab;
  const heading=useRef<HTMLHeadingElement>(null);
  function select(next:typeof sources[number],name='') {
    clearError();
    setTab(next==='Genre'?'Mood':next);
    setInitialName(name);
    if(next!==source) setParams(next==='Genre'?{view:'stations',source:'filters'}:{view:'stations'},{replace:true});
  }
  const { start, busy, error, clearError } = useStationStart(profileId);
  useEffect(()=>{
    if (params.get('pick')) {
      setInitialName(params.get('pick')!.slice(0,80));
      heading.current?.focus();
      heading.current?.scrollIntoView({block:'start'});
    }
  },[params]);
  return <section className="station-hub music-home">
    <header><h1>Stations</h1><Link to="/music/history">Your listening history</Link></header>
    <ContinueStation key={profileId} profileId={profileId} />
    <SavedStations profileId={profileId} contract={memberAccess?.session?.savedStations} launch={{ start, busy, saveRevision, buildFilter(name) {
      select('Genre',name);
      requestAnimationFrame(()=>{heading.current?.focus();heading.current?.scrollIntoView({block:'start'});});
    } }} />
    {busy && <p className="station-request" role="status">Starting station…</p>}
    {error && <p className="station-request" role="alert">{error}</p>}
    <section className="station-builder" aria-label="Start a station">
      <header><h2 ref={heading} tabIndex={-1}>Start a station</h2>
        <div role="group" aria-label="Station source">{sources.map(item =>
          <button key={item} disabled={busy} aria-pressed={item === source} onClick={() => select(item)}>{item}</button>)}</div>
      </header>
      {source === 'Mood' && <>
        <div className="mood-sleeves">{moods.map((name, i) =>
          <button key={name} disabled={busy} aria-label={'Play ' + name + ' station'} onClick={() => void start({ kind: 'mood', moodKey: name.toLowerCase() })}>
            <svg viewBox="0 0 140 100" aria-hidden="true">{Array.from({ length: 15 }, (_, n) =>
              <circle key={n} cx={[88, 20, 110, 55, 105, 32][i]} cy={[92, 6, 45, 106, 0, 72][i]} r={10 + n * 5} />)}</svg>
            <span>{name}</span><Icon name="play" />
          </button>)}</div>
        <button className="deep-cuts" disabled={busy} onClick={() => void start({ kind: 'mood', moodKey: 'unclassified' })}>
          Play songs without a mood tag
        </button>
      </>}
      {source === 'Genre' && <GenreDecade key={initialName} profileId={profileId} busy={busy} start={start}
        initialName={initialName} saved={()=>setSaveRevision(value=>value+1)} />}
      {source === 'Artist' && <div className="station-picker">
        <ArtistPicker play busy={busy} selected={null} onSelect={artist => void start({ kind: 'artist', artistId: artist.id })} />
      </div>}
      {source === 'Playlist' && (loading ? <p role="status">Loading playlists…</p> : playlistError ?
        <p role="alert">{playlistError} <button onClick={retry}>Retry playlists</button></p> :
        !playlists.length ? <p>Start with a playlist of songs you like. <Link to="/music?view=playlists">Create a playlist</Link></p> :
        <ul className="station-playlists">{playlists.map(item => <li key={item.id}>
          <button disabled={busy} onClick={() => void start({ kind: 'playlist', playlistId: item.id })}><Icon name="play" /> {item.name}</button>
        </li>)}</ul>)}
    </section>
    {profileId && <Discovery key={profileId} profileId={profileId} stations={{start,busy}}/>}
    <DailyArtists profileId={profileId} start={start} busy={busy} />
  </section>;
}
