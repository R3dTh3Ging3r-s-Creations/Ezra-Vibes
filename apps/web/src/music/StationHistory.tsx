import { useEffect, useRef, useState } from 'react';
import { profileMusicRequest, type QueueItem, type StationQueuePage, type StationSession } from './music-api';
import {usePlayback} from './PlaybackProvider';
import {queueDetails} from './QueueList';

/** Fetch only the history page being viewed. Playback remains owned by the player. */
export function StationHistory({ session, label, onSelect, playerBusy=false }: { session: StationSession; label: string; onSelect?:(item:QueueItem)=>void; playerBusy?:boolean }) {
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  const initial = (): StationQueuePage => ({ items: session.queue, previousCursor: session.queuePage!.previousCursor, nextCursor: session.queuePage!.nextCursor });
  const [viewedPage, setViewedPage] = useState<{stationId:string;profileId:string;page:StationQueuePage}|null>(null);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const latest = useRef({session,profileId}); latest.current = {session,profileId};
  const operation = useRef(0), mounted = useRef(true), status = useRef<HTMLParagraphElement>(null), pending=useRef<AbortController|null>(null);
  // Follow playback until the listener browses another page. A refresh of
  // the player state must not replace that explicit same-member selection.
  const page = viewedPage?.stationId === session.id && viewedPage.profileId === profileId
    ? viewedPage.page : initial();
  useEffect(() => { setViewedPage(null); }, [session.id, profileId]);
  useEffect(() => {
    mounted.current = true;
    ++operation.current; setBusy(false); setMessage('');
    return () => { mounted.current = false; ++operation.current;pending.current?.abort(); };
  }, [session.id,profileId]);
  async function navigate(direction: 'before' | 'after') {
    const cursor = direction === 'before' ? page.previousCursor : page.nextCursor;
    if (cursor === null || busy) return;
    const version = ++operation.current;
    pending.current?.abort();const controller=new AbortController();pending.current=controller;
    const current = () => mounted.current && latest.current.session.id === session.id &&
      latest.current.profileId === profileId && operation.current === version;
    // A history cursor is stable across playback changes. Only a successful
    // response can follow that same station/member into the newer playback.
    const canReportFailure = () => current() && latest.current.session === session;
    status.current?.focus(); setBusy(true); setMessage('Loading station history…');
    try {
      const next = await profileMusicRequest<StationQueuePage>(profileId,`/api/music/stations/${encodeURIComponent(session.id)}/queue?${direction}=${encodeURIComponent(cursor)}`, {signal:controller.signal}, current, canReportFailure);
      if (!current()) return;
      if (!next.items.length) { setMessage('Station history changed. Showing the current song.'); setViewedPage(null); }
      else { setViewedPage({stationId:session.id,profileId,page:next}); setMessage(''); }
    } catch (error) { if (current()) setMessage(canReportFailure() ? (error as Error).message : ''); }
    finally { if (current()) setBusy(false); }
  }
  const containsCurrent = session.current && page.items.some(item => item.position === session.currentPosition);
  return <>
    <nav aria-label={`${label} pages`}>
      <p ref={status} tabIndex={-1} aria-live="polite">{message || (page.items.length ? `Station history ${page.items[0]!.position + 1}–${page.items[page.items.length - 1]!.position + 1}` : 'No station history yet.')}</p>
      {(import.meta.env.MODE !== 'guest' || page.previousCursor !== null || page.nextCursor !== null) && <>
      <button disabled={busy || page.previousCursor === null} onClick={() => void navigate('before')}>Previous queue page</button>
      <button disabled={busy || page.nextCursor === null} onClick={() => void navigate('after')}>Next queue page</button></>}
      {session.current && !containsCurrent && <button disabled={busy} onClick={() => { status.current?.focus(); setViewedPage(null); setMessage(''); }}>Show current song</button>}
    </nav>
    <ol aria-label={label} start={(page.items[0]?.position ?? 0) + 1}>{page.items.map(item => {
      const current = session.current && item.position === session.currentPosition;
      const details = queueDetails(item);
      return <li key={`${item.position}-${item.mediaItemId}`} aria-current={current ? 'true' : undefined}><span>{item.title}{current ? ' · Current track' : ''}</span>{details && <small className="queue-track-details">{details}</small>}{onSelect&&<button disabled={busy||playerBusy} aria-label={`Play ${item.title}`} onClick={()=>{status.current?.focus();setViewedPage(null);onSelect(item);}}>Play</button>}</li>;
    })}</ol>
  </>;
}
