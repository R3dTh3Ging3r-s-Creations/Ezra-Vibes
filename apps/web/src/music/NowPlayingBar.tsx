import {BookCover} from '../audiobooks/BookCover';
import { SongConsole, SongTransport, StationFeedbackControls } from './PlaybackControls';
import './playback-layout.css';
import { useRef, useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { usePlayback } from './PlaybackProvider';
import { AddToPlaylistDialog } from './AddToPlaylistDialog';
import { SongConsoleSliders } from './SongConsoleSliders';
import { SongDetails } from './SongDetails';
import { Artwork } from './Artwork';
import { QueueList } from './QueueList';
import { StationHistory } from './StationHistory';
import { AudioVisualizer } from './AudioVisualizer';
import { useQueueVisualizerTarget } from './AudioVisualizerTargets';
import { usePlaybackSourceIdentity } from './playback-source-identity';
import { usePlaybackMediaSession } from './usePlaybackMediaSession';
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
export function NowPlayingBar() {
  const player = usePlayback(); const bar = useRef<HTMLElement>(null); const location = useLocation();
  const verified=!!player.memberAccess?.session&&player.memberAccess.path===location.pathname;
  const book = player.activeMedium === 'audiobook' ? player.audiobook : null;
  const owner = player.memberAccess?.session?.profileId;
  const song = player.activeMedium === 'music' ? player.track : null;
  const queueSlot = useQueueVisualizerTarget();
  const [expanded,setExpanded] = useState(false);
  const [expandedSlot,setExpandedSlot] = useState<HTMLDivElement|null>(null);
  const queueSurface = queueSlot && player.source?.kind === 'station' && queueSlot.stationId === player.source.sessionId
    ? queueSlot.element : null;
  const identity=usePlaybackSourceIdentity(verified && player.track && expanded ? player.source : null,player.session,verified?player.memberAccess:null);
  const sourceLink=identity&&player.source?.kind==='station'&&player.session?.id===player.source.sessionId
    ? { title:identity.title,to:'/music/stations/'+encodeURIComponent(player.session.id) }
    : identity&&player.source?.kind==='playlist'
      ? { title:identity.title,to:'/music/playlists/'+encodeURIComponent(player.source.playlistId) } : null;
  usePlaybackMediaSession(!verified || player.memberAccess?.status || !owner ? null : book ? {
    ...book,
    key: JSON.stringify([owner, 'book', book.id, book.chapterId]),
    artist: book.chapter, artwork: {kind:'book',id:book.id,profileId:owner},
  } : song ? {
    key: JSON.stringify([owner, 'music', player.source, song.mediaItemId, song.position]),
    title: song.title, artist: song.artist ?? '', album: song.album ?? undefined,
    artwork: {kind:'track',id:song.mediaItemId,profileId:owner},
    playing: player.playing, ready: player.ready,
    position: player.time, duration: player.duration, playbackRate: 1,
    toggle: player.toggle, stop: player.stop, seek: player.seek,
    previous: player.canPrevious && !player.busy ? () => player.previous() : undefined,
    next: player.canNext && !player.busy ? player.skipTrack : undefined,
  } : null);
  useEffect(() => { if (!bar.current) return; const observer = new ResizeObserver(entries => document.documentElement.style.setProperty('--player-height', `${entries[0].borderBoxSize[0].blockSize}px`)); observer.observe(bar.current); return () => { observer.disconnect(); document.documentElement.style.removeProperty('--player-height'); }; }, [!!player.track, !!book]); const sheet = useRef<HTMLDialogElement>(null); const opener = useRef<HTMLButtonElement>(null);
  const close = () => { sheet.current?.close(); setExpanded(false); opener.current?.focus(); };
  useEffect(()=>{if(!verified&&sheet.current?.open){sheet.current.close();setExpanded(false);}},[verified]);
  const warnings = player.audiobookFailures.filter(failure => location.pathname !== `/audiobooks/${encodeURIComponent(failure.bookId)}`).map(failure =>
    <p role="alert" key={failure.bookId}>{failure.message} <Link to={`/audiobooks/${encodeURIComponent(failure.bookId)}`}>Review audiobook position</Link></p>);
  const bookPageOpen = !!book && location.pathname === `/audiobooks/${encodeURIComponent(book.id)}`;
  if(book&&!verified)return <section ref={bar} className="now-playing" aria-label="Now playing controls"><p>Checking access. Progress saving is paused.</p>{book.playing&&<button onClick={book.toggle}>Pause audiobook</button>}</section>;
  if (book) return <section ref={bar} className="now-playing" aria-label="Now playing controls">
    <BookCover book={book} placement="player"/>
    <div className="playing-title"><strong>{book.title}</strong><span>{book.chapter}</span></div>
    <div className="player-transport"><button disabled={!book.ready} onClick={() => book.skip(-15)}>Back 15 seconds</button><button className="primary-play" disabled={!book.ready} onClick={book.toggle}>{book.playing?'Pause audiobook':'Play audiobook'}</button><button disabled={!book.ready} onClick={() => book.skip(15)}>Forward 15 seconds</button></div>
    <div className={bookPageOpen?"desktop-seek":"desktop-seek audiobook-quick-seek"}><label>Chapter position<input aria-label="Audiobook chapter position" aria-valuetext={book.duration===null?clock(book.position):clock(book.position)+" of "+clock(book.duration)} disabled={!book.ready||book.duration===null||book.duration<=0} type="range" min="0" max={Math.max(book.duration??book.position,1)} step="0.1" value={Math.min(book.position,Math.max(book.duration??book.position,1))} onChange={event=>book.seek(Number(event.target.value))} /></label><span>{clock(book.position)} / {book.duration===null?'--:--':clock(book.duration)}</span></div>
    <Link to={`/audiobooks/${encodeURIComponent(book.id)}`}>Open audiobook</Link>
    {!bookPageOpen && book.error && <p role="alert">{book.error} <Link to={`/audiobooks/${encodeURIComponent(book.id)}`}>Review audiobook playback</Link></p>}
    {!bookPageOpen && book.saveError && !warnings.length && <p role="alert">{book.saveError} <Link to={`/audiobooks/${encodeURIComponent(book.id)}`}>Review position</Link></p>}
    {!bookPageOpen && book.message && <p role="status">{book.message}</p>}
    {warnings}
  </section>;
  if (!player.track) return <>{warnings}{player.error && <p role="alert">{player.error}</p>}</>;
  const hosted = import.meta.env.MODE === 'guest';
  const details = <>
    {player.source?.kind === 'station' ? <Link to={`/music/stations/${player.source.sessionId}`} onClick={close}>Open station player</Link> : null}
    <h3>Queue</h3>
    {hosted && verified && player.source?.kind !== 'station' && player.queue.length > 1 &&
      <p className="queue-position">Track {player.index + 1} of {player.queue.length}</p>}{verified && (player.source?.kind === 'station' && player.session?.queuePage ? <StationHistory key={player.session.id} session={player.session} label="Playback queue" onSelect={player.selectQueue} playerBusy={player.busy} /> : <QueueList key={JSON.stringify(player.source)} label="Playback queue" items={player.queue} currentIndex={player.index} onSelect={player.selectQueue} busy={player.busy} />)}
  </>;
  return <section ref={bar} className="now-playing" aria-label="Now playing controls">
    {verified && owner && song && <AudioVisualizer key={owner} target={expanded ? expandedSlot??queueSurface : queueSurface} audio={player.musicAudioElement} mediaItemId={song.mediaItemId} sourceKey={JSON.stringify([owner,player.source,song.mediaItemId,song.position])} playing={player.playing} ready={player.ready} />}
    {warnings}
    <Artwork title={player.track.title} artist={player.track.artist} src={`/api/media/${encodeURIComponent(player.track.mediaItemId)}/artwork`} />
    <div className="playing-title"><strong>{player.track.title}</strong><span>{player.track.artist || 'Unknown artist'}</span></div>
    <SongTransport rail canPrevious={player.canPrevious} canNext={player.canNext} busy={player.busy} ready={player.ready} playing={player.playing} onPrevious={()=>player.previous()} onToggle={player.toggle} onNext={player.skipTrack}/>
    <div className="desktop-seek"><label>Seek within track<input aria-label="Seek within track" type="range" min="0" max={Math.max(player.duration, 1)} value={Math.min(player.time, Math.max(player.duration, 1))} onChange={event => player.seek(Number(event.target.value))} /></label><span>{clock(player.time)} / {clock(player.duration)}</span><label>Volume<input aria-label="Volume" type="range" min="0" max="1" step="0.05" value={player.volume} onChange={event => player.setVolume(Number(event.target.value))} /></label></div><div className="bar-save">{verified && (player.source?.kind !== 'station' ? <AddToPlaylistDialog key={player.memberAccess?.session?.profileId} track={player.track} /> : <Link to={`/music/stations/${player.source.sessionId}`}>Open station player</Link>)}</div><button ref={opener} aria-haspopup="dialog" disabled={!verified} onClick={() => { setExpanded(true); sheet.current?.showModal(); }}>Player &amp; queue</button>
    {!expanded && player.error && <p role="alert"><span className="bar-error-details">{player.error} <button onClick={player.retry}>Retry playback</button></span><span className="mini-error">Playback needs attention. Open the player to retry.</span></p>}{!expanded && player.source?.kind !== 'station' && player.message && <p role="status">{player.message}</p>}
    <dialog className="player-sheet playback-sheet" ref={sheet} aria-labelledby="player-sheet-title" onCancel={event => { if (event.target === event.currentTarget) close(); }}><button className="sheet-close" onClick={close}>Close player</button><div className="playback-hero">
      <Artwork title={player.track.title} artist={player.track.artist} src={`/api/media/${encodeURIComponent(player.track.mediaItemId)}/artwork`} /><div className="playback-hero-copy">{sourceLink&&<p className="station-source-caption"><Link to={sourceLink.to} onClick={close}>{sourceLink.title}</Link></p>}<p className="playback-eyebrow">Now playing</p><h2 id="player-sheet-title">{player.track.title}</h2><p className="playback-artist">{player.track.artist || 'Unknown artist'}</p>{player.track.album && <p className="playback-album">{player.track.album}</p>}</div></div><SongConsole>{expanded && verified && song && <div className="song-console-visualizer" ref={setExpandedSlot} />}
      <SongTransport canPrevious={player.canPrevious} canNext={player.canNext} busy={player.busy} ready={player.ready} playing={player.playing} onPrevious={()=>player.previous()} onToggle={player.toggle} onNext={player.skipTrack}/>
      {expanded && verified && <SongConsoleSliders time={player.time} duration={player.duration} volume={player.volume} ready={player.ready} onSeek={player.seek} onVolume={player.setVolume}/>}
      {expanded && verified && player.source?.kind === 'station' && <StationFeedbackControls vote={player.session?.currentVote} busy={player.busy} onVote={player.feedback} />}
    </SongConsole>{expanded && verified && <>{player.error && <p role="alert">{player.error} <button onClick={player.retry}>Retry playback</button></p>}{player.message && <p role="status">{player.message}</p>}<AddToPlaylistDialog key={player.memberAccess?.session?.profileId} track={player.track} />{hosted ? <details className="station-facts"><summary>Song details</summary><SongDetails track={player.track} mood={player.source?.kind === 'station'} compact /></details> :
      <SongDetails track={player.track} mood={player.source?.kind === 'station'} compact />}{details}</>}</dialog>
  </section>;
}
