import { StationFeedbackControls } from './PlaybackControls';
import './playback-layout.css';
import { Link } from 'react-router-dom';
import { Artwork } from './Artwork';
import type { StationSession } from './music-api';
import { AddToPlaylistDialog } from './AddToPlaylistDialog';
import { SongDetails } from './SongDetails';
import { PlayerQueue } from './PlayerQueue';
import { SaveStationMixDialog } from './SaveStationMixDialog';

export interface StationSourcePresentation { title: string; to?: string; }

export function PlayerPage({ session, busy, message, onFeedback, onSkip, onPrevious, onSave, sourcePresentation }: {
  session: StationSession; busy: boolean; message: string; sourcePresentation?: StationSourcePresentation | null;
  onFeedback: (vote: 'up' | 'down') => void; onSkip: () => void; onPrevious: (position: number) => void;
  onSave: (name: string) => Promise<boolean>;
}) {
  const sourceLabel = sourcePresentation?.title.trim() || 'Station';
  const sourceHref = sourcePresentation?.to;
  const sourceCaption = <p className="station-source-caption">{sourceHref && /^\/music(?:[/?#]|$)/.test(sourceHref) && !sourceHref.includes('\\')
    ? <Link to={sourceHref}>{sourceLabel}</Link> : sourceLabel}</p>;
  if (!session.current) return <>{sourceCaption}<p className="station-feedback-note">Feedback is private to you and this station.</p><h1>No songs available for this station</h1><p>Every available song may be excluded. Review your thumbs-down songs to let one play again.</p><PlayerQueue session={session} /></>;
  return <>
    <header className="playback-hero station-hero">
      <Artwork className="station-art" title={session.current.title} artist={session.current.artist} src={`/api/media/${encodeURIComponent(session.current.mediaItemId)}/artwork`} />
      <div className="playback-hero-copy">
        {sourceCaption}
        <p className="playback-eyebrow">Now playing</p>
        <h1>{session.current.title}</h1>
        <p className="playback-artist">{session.current.artist || 'Unknown artist'}</p>
        {session.current.album && <p className="playback-album">{session.current.album}</p>}
      </div>
    </header>
    <SongDetails track={session.current} mood />
    <div className="admin-actions station-playback-actions">
      <AddToPlaylistDialog track={session.current} busy={busy} />
      <SaveStationMixDialog busy={busy} onSave={onSave} />
    </div>
    {message && <p role="status">{message}</p>}
    <PlayerQueue session={session} feedback={<StationFeedbackControls vote={session.currentVote} busy={busy} onVote={onFeedback}/>}/>
  </>;
}
