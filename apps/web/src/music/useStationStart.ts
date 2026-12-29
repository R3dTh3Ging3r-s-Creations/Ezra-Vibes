import { useEffect, useRef, useState } from 'react';
import { profileMusicRequest, type StationSeed, type StationSession } from './music-api';
import { usePlayback } from './PlaybackProvider';

export function useStationStart(profileId: string) {
  const { playStation } = usePlayback();
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => { request.current?.abort(); request.current = null; }, [profileId]);
  async function start(seed: StationSeed, savedId?: string) {
    if (!profileId || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const endpoint = savedId ? '/api/music/saved-stations/' + encodeURIComponent(savedId) + '/start' : '/api/music/stations';
      const session = await profileMusicRequest<StationSession>(profileId, endpoint, {
        method: 'POST', body: JSON.stringify(savedId ? {} : { seed }), signal: controller.signal,
      }, () => !controller.signal.aborted);
      if (!controller.signal.aborted) playStation(profileId, session);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof TypeError
        ? 'Could not reach the station. Check your connection and try again.' : (cause as Error).message);
    } finally {
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  }
  return { start, busy, error, clearError: () => setError('') };
}
