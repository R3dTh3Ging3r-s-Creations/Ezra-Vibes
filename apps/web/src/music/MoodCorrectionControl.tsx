import { useEffect, useRef, useState } from 'react';
import { profileMusicRequest, type MoodSnapshot } from './music-api';
import {usePlayback} from './PlaybackProvider';

const moods = ['calm', 'energetic', 'focused', 'melancholy', 'romantic', 'upbeat', 'unclassified'];

export function MoodCorrectionControl({ trackId }: { trackId: string }) {
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  return profileId ? <TrackMood key={JSON.stringify([profileId,trackId])} profileId={profileId} trackId={trackId} /> : null;
}

function TrackMood({ profileId, trackId }: { profileId: string; trackId: string }) {
  const [attempt,retry]=useState(0);
  const [snapshot, setSnapshot] = useState<MoodSnapshot | null>(null);
  const [selectedMood, setSelectedMood] = useState('unclassified');
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false);
  const [error, setError] = useState(''), [message, setMessage] = useState('');
  const pending=useRef(new AbortController());

  useEffect(() => {
    const controller=new AbortController();pending.current=controller;
    let active = true;
    setLoading(true); setError(''); setMessage(''); setSnapshot(null);
    profileMusicRequest<MoodSnapshot>(profileId,`/api/music/moods/${trackId}`,{signal:controller.signal}).then(value => {
      if (!active) return;
      setSnapshot(value); setSelectedMood(value.personalCorrection ?? value.moodKey);
    }).catch(reason => { if (active) setError((reason as Error).message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false;controller.abort(); };
  }, [trackId,profileId,attempt]);

  async function save() {
    setBusy(true); setError(''); setMessage('');
    const signal=pending.current.signal;
    try {
      const value = await profileMusicRequest<MoodSnapshot>(profileId,`/api/music/moods/${trackId}`, { method: 'PUT',signal, body: JSON.stringify({ moodKey: selectedMood }) });
      if (signal.aborted) return;
      setSnapshot(value); setSelectedMood(value.personalCorrection ?? value.moodKey); setMessage('Mood correction saved');
    } catch (reason) { if (!signal.aborted) setError((reason as Error).message); }
    finally { if (!signal.aborted) setBusy(false); }
  }

  async function clear() {
    setBusy(true); setError(''); setMessage('');
    const signal=pending.current.signal;
    try {
      const value = await profileMusicRequest<MoodSnapshot>(profileId,`/api/music/moods/${trackId}`, { method: 'DELETE',signal });
      if (signal.aborted) return;
      setSnapshot(value); setSelectedMood(value.moodKey); setMessage('Mood correction cleared');
    } catch (reason) { if (!signal.aborted) setError((reason as Error).message); }
    finally { if (!signal.aborted) setBusy(false); }
  }

  if (loading) return <p role="status">Loading mood information...</p>;
  if (!snapshot) return error ? <p role="alert">{error} <button type="button" onClick={()=>retry(n=>n+1)}>Retry mood</button></p> : null;

  return <div className="song-mood">
    <p className="song-current-mood">Current mood: {snapshot.moodKey}</p>
    <details><summary>Mood and corrections</summary>
    <p>Baseline guess: {snapshot.baselineMood}</p>
    <p>Your correction: {snapshot.personalCorrection ?? 'none'}</p>
    <p>Shared consensus: {snapshot.consensus ? `${snapshot.consensus.moodKey} (${snapshot.consensus.votes} members)` : 'none'}</p>
    <label>Correct mood
      <select value={selectedMood} onChange={event => setSelectedMood(event.target.value)} disabled={busy}>
        {moods.map(mood => <option key={mood} value={mood}>{mood}</option>)}
      </select>
    </label>
    <button disabled={busy} onClick={() => void save()}>Save mood correction</button>
    <button disabled={busy} onClick={() => void clear()}>Clear my correction</button>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    </details>
  </div>;
}
