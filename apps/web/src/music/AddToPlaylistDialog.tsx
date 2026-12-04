import { useEffect, useRef, useState } from 'react';
import { profileMusicRequest, type PlaylistSummary } from './music-api';
import {usePlayback} from './PlaybackProvider';

export function AddToPlaylistDialog({ track, busy = false }: { track: { mediaItemId: string; title: string }; busy?: boolean }) {
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  const [pickerTrack, setPickerTrack] = useState<{ mediaItemId: string; title: string } | null>(null), [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null), generation = useRef(0), pending=useRef(new AbortController());
  useEffect(()=>{const controller=new AbortController();pending.current=controller;return()=>{++generation.current;controller.abort();};},[]);
  const [loading, setLoading] = useState(false);
  useEffect(() => { if (pickerTrack) dialog.current?.showModal(); }, [pickerTrack]);
  function closePicker() { ++generation.current; dialog.current?.close(); setPickerTrack(null); trigger.current?.focus(); }
  const [selectedPlaylist, setSelectedPlaylist] = useState(''), [adding, setAdding] = useState(false), [added, setAdded] = useState(false), [error, setError] = useState('');
  async function openPicker() {
    const version = ++generation.current;
    setError(''); setAdded(false); setPickerTrack({ ...track }); setSelectedPlaylist(''); setPlaylists([]); setLoading(true);
    try { const result = await profileMusicRequest<PlaylistSummary[]>(profileId,'/api/music/playlists',{signal:pending.current.signal}); if (version === generation.current) setPlaylists(result); }
    catch (cause) { if (version === generation.current) { setError((cause as Error).message); setPlaylists([]); } }
    finally { if (version === generation.current) setLoading(false); }
  }
  async function addCurrentTrack() {
    if (!selectedPlaylist || !pickerTrack || adding) return;
    const version = generation.current;
    setAdding(true); setError(''); setAdded(false);
    try {
      await profileMusicRequest(profileId,`/api/music/playlists/${selectedPlaylist}/items`, { method: 'POST',signal:pending.current.signal, body: JSON.stringify({ mediaItemId: pickerTrack.mediaItemId }) });
      if (version === generation.current) setAdded(true);
    } catch (cause) { if (version === generation.current) setError((cause as Error).message); }
    finally { setAdding(false); }
  }
  return <>
    <button ref={trigger} disabled={busy} onClick={openPicker}>Add current track to playlist</button>
    <dialog ref={dialog} aria-label="Add current track" onCancel={event => { event.preventDefault(); if (!adding) closePicker(); }}>
      <h2>Add {pickerTrack?.title} to playlist</h2><p>Your private playlists</p>
      {loading && <p role="status">Loading playlists…</p>}
      <label>Choose a playlist
        <select aria-label="Choose a playlist" disabled={loading || adding} value={selectedPlaylist} onChange={event => { setSelectedPlaylist(event.target.value); setAdded(false); }}>
          <option value="">Select a playlist</option>
          {playlists.map(playlist => <option key={playlist.id} value={playlist.id}>{playlist.name}</option>)}
        </select>
      </label>
      <button disabled={!selectedPlaylist || adding || added || loading} onClick={() => void addCurrentTrack()}>Add current track</button>
      <button disabled={adding} onClick={closePicker}>{added ? 'Close' : 'Cancel'}</button>
      {!loading && !playlists.length && !error && <p>Create a personal playlist before adding tracks.</p>}
      {added && <p role="status">Added to playlist</p>}
      {error && <p role="alert">{error}</p>}
    </dialog>
  </>;
}
