import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { musicRequest,profileMusicRequest, type Playlist, type StationSession } from './music-api';
import { PlaylistEditor } from './PlaylistEditor';
import { usePlayback } from './PlaybackProvider';

export function PlaylistPage() {
  const { playPlaylist,playStation,memberAccess } = usePlayback();
  const profileId=memberAccess?.session?.profileId??'';
  const { id } = useParams(), navigate = useNavigate();
  const [playlist, setPlaylist] = useState<Playlist | null>(null), [error, setError] = useState('');
  const [revision, setRevision] = useState(0), [starting, setStarting] = useState(false);
  const scope = useRef({ id, profileId, generation: 0 }),startingRequest=useRef<AbortController|null>(null);
  if (scope.current.id !== id||scope.current.profileId!==profileId) scope.current = { id,profileId, generation: scope.current.generation + 1 };
  const generation = scope.current.generation;
  const current = () => scope.current.id === id && scope.current.profileId===profileId && scope.current.generation === generation;
  function refresh() { ++scope.current.generation; setPlaylist(null); setError(''); setRevision(value => value + 1); }
  useEffect(() => {
    let active = true;const controller=new AbortController();
    const requestGeneration = scope.current.generation;
    const isCurrent = () => active && scope.current.id === id && scope.current.generation === requestGeneration;
    setPlaylist(null); setError('');setStarting(false);
    profileMusicRequest<Playlist>(profileId,`/api/music/playlists/${id}`,{signal:controller.signal},isCurrent).then(value => {
      if (isCurrent()) setPlaylist(value);
    }).catch(error => { if (isCurrent()) setError(error.message); });
    return () => { active = false; controller.abort();startingRequest.current?.abort(); ++scope.current.generation; };
  }, [id, profileId, revision]);
  function update(value: Playlist) { if (current()) { setPlaylist(value); setError(''); } }
  async function startStation() {
    if (!playlist || starting||!profileId) return;
    const controller=new AbortController();startingRequest.current=controller;const valid=()=>current()&&!controller.signal.aborted;
    setStarting(true); setError('');
    try {
      const session = await musicRequest<StationSession>('/api/music/stations', { method: 'POST',headers:{'X-Expected-Profile-Id':profileId},signal:controller.signal, body: JSON.stringify({ seed: { kind: 'playlist', playlistId: playlist.id } }) },valid);
      if (valid() && import.meta.env.MODE==='guest') playStation(profileId,session);
      else if (valid()) navigate(`/music/stations/${session.id}`);
    } catch (cause) { if (valid()) setError((cause as Error).message); } finally { if (valid())setStarting(false);if(startingRequest.current===controller)startingRequest.current=null; }
  }
  return <section>
    <Link to="/music">Back to music</Link>
    <button onClick={refresh}>Refresh playlist</button>
    {error && <p role="alert">{error}</p>}
    {playlist ? <>
      <h1>{playlist.name}</h1><p>Private playlist · Only you can see this playlist.</p>
      <button disabled={!playlist.items.some(item => item.availability === 'ready')} onClick={() => playPlaylist(playlist)}>Play playlist</button>
      <button disabled={starting || !playlist.items.some(item => item.availability === 'ready')} onClick={() => void startStation()}>Start station from playlist</button>
      <PlaylistEditor key={playlist.id} playlist={playlist} onChange={update} onDelete={() => { if (current()) navigate('/music'); }} onError={message => { if (current()) setError(message); }} onPlay={index => playPlaylist(playlist, playlist.items.slice(0, index).filter(item => item.availability === 'ready').length)} />
    </> : !error && <p role="status">Loading playlist…</p>}
  </section>;
}
