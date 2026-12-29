import { libraryStationName } from './library-station';
import { useEffect, useRef, useState } from 'react';
import type { PlaybackSource } from './PlaybackProvider';
import { profileMusicRequest, type StationSession } from './music-api';

export interface PlaybackSourceIdentity { title: string; to: string }
type Access = { session: { profileId: string } | null; status?: 'checking' | 'denied' | 'unavailable' } | null;
type ReadSource = { profileId: string; kind: 'artist' | 'playlist'; id: string; station: boolean };
export type PlaybackSourcePlan = {
  key: string;
  fallback: PlaybackSourceIdentity;
  lookup?: ReadSource;
};

// These are the labels already shown by StationStart, not a guess from the current song.
const moods = new Map([
  ['calm', 'Calm'], ['energetic', 'Energetic'], ['focused', 'Focused'], ['melancholy', 'Melancholy'],
  ['romantic', 'Romantic'], ['upbeat', 'Upbeat'], ['unclassified', 'Unclassified'],
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const stations = '/music?view=stations';
const playlists = '/music?view=playlists';

export function playbackSourcePlan(source: PlaybackSource | null, session: StationSession | null, access: Access): PlaybackSourcePlan | null {
  const profileId = access?.status ? '' : access?.session?.profileId;
  if (!profileId || !source || source.kind === 'track') return null;
  if (source.kind === 'playlist') {
    const id = source.playlistId;
    return { key: JSON.stringify([profileId, 'playlist', id]), fallback: { title: 'Your playlist', to: playlists },
      lookup: uuid.test(id) ? { profileId, kind: 'playlist', id, station: false } : undefined };
  }
  if (session?.id !== source.sessionId) return null;
  const seed = session.seed;
  if(seed.kind==='filter'){
    const key=JSON.stringify([profileId,'station',session.id,'filter',seed.version,[...seed.filter.decades].sort((a,b)=>a-b),[...seed.filter.genres].sort(),seed.preset??null]);
    const title=seed.preset?.id==='library-tags' ? libraryStationName(seed.filter) : 'Your rule station';
    return {key,fallback:{title,to:stations}};
  }
  const id = seed.kind === 'artist' ? seed.artistId : seed.kind === 'playlist' ? seed.playlistId : seed.moodKey;
  const key = JSON.stringify([profileId, 'station', session.id, seed.kind, id]);
  if (seed.kind === 'mood') {
    const label = moods.get(id);
    return { key, fallback: { title: label ? label + ' station' : 'Your mood station', to: stations } };
  }
  return { key, fallback: { title: seed.kind === 'artist' ? 'Your artist station' : 'Your playlist station',
      to: seed.kind === 'playlist' ? playlists : stations },
    lookup: uuid.test(id) ? { profileId, kind: seed.kind, id, station: true } : undefined };
}

// Only these existing fixed, profile-bound GETs are admitted. Neither link nor lookup
// starts a station, fetches audio, enqueues an item, or reads unrelated saved station names.
export async function resolvePlaybackSource(
  request: ReadSource, signal: AbortSignal, isCurrent: () => boolean, read = profileMusicRequest,
): Promise<PlaybackSourceIdentity | null> {
  if (!uuid.test(request.id) || signal.aborted || !isCurrent()) return null;
  const id = encodeURIComponent(request.id);
  const collection = request.kind === 'artist' ? 'artists' : 'playlists';
  const result = await read<{ id?: unknown; name?: unknown }>(request.profileId, '/api/music/' + collection + '/' + id,
    { signal }, isCurrent);
  if (signal.aborted || !isCurrent() || !result || result.id !== request.id || typeof result.name !== 'string' || !result.name.trim()) return null;
  const name = result.name.trim();
  return { title: request.station ? name + ' station' : name,
    to: request.kind === 'artist' ? '/music?artistId=' + id : '/music/playlists/' + id };
}

export function usePlaybackSourceIdentity(source: PlaybackSource | null, session: StationSession | null, access: Access): PlaybackSourceIdentity | null {
  const plan = playbackSourcePlan(source, session, access), key = plan?.key;
  const lookup = plan?.lookup;
  const currentKey = useRef(key);
  currentKey.current = key;
  const [resolved, setResolved] = useState<{ key: string; identity: PlaybackSourceIdentity } | null>(null);
  const profileId = lookup?.profileId, kind = lookup?.kind, id = lookup?.id, station = lookup?.station;
  useEffect(() => {
    if (!key || !profileId || !kind || !id || station === undefined) { setResolved(null); return; }
    setResolved(null);
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && currentKey.current === key;
    void resolvePlaybackSource({ profileId, kind, id, station }, controller.signal, current).then(identity => {
      if (identity && current()) setResolved({ key, identity });
    }).catch(() => {});
    return () => controller.abort();
  }, [key, profileId, kind, id, station]);
  if (!plan) return null;
  return resolved?.key === plan.key ? resolved.identity : plan.fallback;
}
