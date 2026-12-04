import type { TrackSummary } from './music-api';

export function groupTrackVersions(tracks: readonly TrackSummary[]): TrackSummary[][] {
  const groups = new Map<string, TrackSummary[]>();
  const normalize = (label: string) => label.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
  for (const track of tracks) {
    const title = normalize(track.title);
    const artistLabel = normalize(track.artist ?? '');
    // A known catalog alias, not global accent folding that might merge other artists.
    const artist = artistLabel === 'blue oyster cult' ? 'blue öyster cult' : artistLabel;
    const album = normalize(track.album ?? '');
    // This is a visual grouping, not a recording identity. Preserve every ID.
    const key = title && artist && album
      ? JSON.stringify([title, artist, album])
      : JSON.stringify([track.id]);
    const group = groups.get(key);
    if (group) group.push(track);
    else groups.set(key, [track]);
  }
  return [...groups.values()];
}

export function trackVersionDuration(track: TrackSummary, group: readonly TrackSummary[]): string | null {
  const duration = track.durationSeconds;
  if (duration === null || !Number.isFinite(duration) || duration < 0) return null;
  const seconds = Math.floor(duration);
  const whole = String(seconds % 60).padStart(2, '0');
  const sameSecond = group.some(other => other.id !== track.id && other.durationSeconds !== null &&
    Math.floor(other.durationSeconds) === seconds && other.durationSeconds !== duration);
  const fraction = sameSecond ? '.' + String(Math.floor((duration - seconds) * 100 + 1e-8)).padStart(2, '0') : '';
  return Math.floor(seconds / 60) + ':' + whole + fraction;
}
