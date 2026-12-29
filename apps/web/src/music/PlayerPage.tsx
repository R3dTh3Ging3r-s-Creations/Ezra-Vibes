import type { ReactNode } from 'react';
import { usePlayback } from './PlaybackProvider';
import { SongConsoleSliders } from './SongConsoleSliders';
import { SongConsole, SongTransport, StationFeedbackControls } from './PlaybackControls';
import './playback-layout.css';
import { Link } from 'react-router-dom';
import { Artwork } from './Artwork';
import type { StationSession } from './music-api';
import { AddToPlaylistDialog } from './AddToPlaylistDialog';
import { SongDetails } from './SongDetails';
import { PlayerQueue } from './PlayerQueue';
import { SaveStationMixDialog } from './SaveStationMixDialog';

export interface StationSourcePresentation { title: string; to?: string; }

export function PlayerPage({ session, busy, message, onFeedback, onSkip, onPrevious, onSave, sourcePresentation, favorite }: {
  favorite?: ReactNode;
  session: StationSession; busy: boolean; message: string; sourcePresentation?: StationSourcePresentation | null;
  onFeedback: (vote: 'up' | 'down') => void; onSkip: () => void; onPrevious: (position: number) => void;
  onSave: (name: string) => Promise<boolean>;
}) {
  const player = usePlayback();
  const hosted = import.meta.env.MODE === 'guest';
  const reactions = <StationFeedbackControls vote={session.currentVote} busy={busy} onVote={onFeedback}/>;
  const sourceLabel = sourcePresentation?.title.trim() || 'Station';
  const sourceHref = sourcePresentation?.to;
  const sourceCaption = <p className="station-source-caption">{sourceHref && /^\/music(?:[/?#]|$)/.test(sourceHref) && !sourceHref.includes('\\')
    ? <Link to={sourceHref}>{sourceLabel}</Link> : sourceLabel}</p>;
  if (!session.current) return <>{sourceCaption}<p className="station-feedback-note">Feedback is private to you and this station.</p><h1>No songs available for this station</h1><p>Every available song may be excluded. Review your thumbs-down songs to let one play again.</p>{favorite}<PlayerQueue session={session} /></>;
  return <>
    <header className="playback-hero station-hero">
      <Artwork className="station-art" title={session.current.title} artist={session.current.artist} src={`/api/media/${encodeURIComponent(session.current.mediaItemId)}/artwork`} />
      <div className="playback-hero-copy">
        {sourceCaption}
        {!hosted && <p className="playback-eyebrow">Now playing</p>}
        <h1>{session.current.title}</h1>
        <p className="playback-artist">{session.current.artist || 'Unknown artist'}</p>
        {session.current.album && <p className="playback-album">{session.current.album}</p>}
      </div>
    </header>
    {hosted ? <SongConsole>
      <SongTransport canPrevious={player.canPrevious} canNext={player.canNext} busy={busy} ready={player.ready}
        playing={player.playing} onPrevious={() => player.previous()} onToggle={player.toggle} onNext={onSkip} />
      {reactions}
      <SongConsoleSliders time={player.time} duration={player.duration} volume={player.volume}
        ready={player.ready} onSeek={player.seek} onVolume={player.setVolume}/>
    </SongConsole> : <SongDetails track={session.current} mood />}
    <div className="admin-actions station-playback-actions">
      {favorite}
      <AddToPlaylistDialog track={session.current} busy={busy} />
      <SaveStationMixDialog busy={busy} onSave={onSave} />
    </div>
    {message && <p role="status">{message}</p>}
    {hosted && <details className="station-facts"><summary>Song details and mood</summary><SongDetails track={session.current} mood /></details>}
    <PlayerQueue session={session} feedback={hosted ? undefined : reactions}/>
  </>;
}
