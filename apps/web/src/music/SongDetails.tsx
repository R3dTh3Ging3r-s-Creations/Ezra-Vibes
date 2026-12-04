import { useId } from 'react';
import { SongMetadataFacts } from './SongMetadataFacts';
import { MoodCorrectionControl } from './MoodCorrectionControl';
import type { QueueItem } from './music-api';

export function SongDetails({ track, mood = false, compact = false }: { track: QueueItem; mood?: boolean; compact?: boolean }) {
  const id=useId();
  const duration=typeof track.duration==='number' && Number.isFinite(track.duration) && track.duration>0 ? Math.floor(track.duration) : null;
  const heading=compact?<h3 id={id}>Song details</h3>:<h2 id={id}>Song details</h2>;
  return <section className="song-details" aria-labelledby={id}>
    {heading}
    <dl className="song-details-facts">
      <div><dt>Title</dt><dd>{track.title}</dd></div>
      {track.artist?.trim() && <div><dt>Artist</dt><dd>{track.artist}</dd></div>}
      {track.album?.trim() && <div><dt>Album</dt><dd>{track.album}</dd></div>}
      {duration!==null && <div><dt>Duration</dt><dd>{Math.floor(duration/60)}:{String(duration%60).padStart(2,'0')}</dd></div>}
      <SongMetadataFacts trackId={track.mediaItemId} />
    </dl>
    {mood && <MoodCorrectionControl trackId={track.mediaItemId} />}
  </section>;
}
