import type { ReactNode } from 'react';
import type { StationSession } from './music-api';
import { QueueList } from './QueueList';
import { StationHistory } from './StationHistory';
import { usePlayback } from './PlaybackProvider';
import { QueueVisualizerSlot } from './AudioVisualizerTargets';

export function PlayerQueue({ session, feedback }: { session: StationSession; feedback?: ReactNode }) {
  const player=usePlayback(),select=player.source?.kind==='station'&&player.source.sessionId===session.id?player.selectQueue:undefined;
  return <section className="station-queue-panel" aria-label="Station queue"><h2>Station queue</h2><p className="station-queue-intro">Browse the queue or replay an earlier track.</p>
    <div className="song-console station-queue-console"><QueueVisualizerSlot stationId={session.id} />{feedback}</div>
    {session.queuePage ? <StationHistory key={session.id} session={session} label="Station queue" onSelect={select} playerBusy={player.busy} /> : <QueueList key={session.id} label="Station queue" items={session.queue} currentIndex={session.current ? session.queue.findIndex(item => item.position === session.currentPosition) : -1} onSelect={select} busy={player.busy} />}
  </section>;
}
