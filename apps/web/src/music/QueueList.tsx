import { useLayoutEffect, useRef, useState } from 'react';
import type { QueueItem } from './music-api';

const PAGE_SIZE = 50;

export function queueDetails({ artist, album, duration }: QueueItem) {
  const seconds = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0
    ? Math.floor(duration) : null;
  const time = seconds === null ? null
    : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return [artist, album, time].filter(Boolean).join(' · ');
}

/** Limit mounted rows while keeping the complete playback queue untouched. */
export function QueueList({ items, currentIndex, label, onSelect, busy=false }: { items: QueueItem[]; currentIndex: number; label: string; onSelect?:(item:QueueItem)=>void; busy?:boolean }) {
  const [page, setPage] = useState(() => Math.max(0, Math.floor(currentIndex / PAGE_SIZE)));
  const previousPage = useRef<HTMLButtonElement>(null), nextPage = useRef<HTMLButtonElement>(null);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const shownPage = Math.min(page, lastPage);
  const start = shownPage * PAGE_SIZE;
  const currentPage = Math.floor(currentIndex / PAGE_SIZE);
  const focusAfterPage = useRef<'previous' | 'next' | null>(null);
  useLayoutEffect(() => {
    if (focusAfterPage.current === 'previous') previousPage.current?.focus();
    if (focusAfterPage.current === 'next') nextPage.current?.focus();
    focusAfterPage.current = null;
  }, [shownPage]);
  return <>
    {items.length > PAGE_SIZE && <nav aria-label={`${label} pages`}>
      <p aria-live="polite">Songs {start + 1}–{Math.min(start + PAGE_SIZE, items.length)} of {items.length}</p>
      <button ref={previousPage} disabled={shownPage === 0} onClick={() => { if (shownPage === 1) focusAfterPage.current = 'next'; setPage(shownPage - 1); }}>Previous queue page</button>
      <button ref={nextPage} disabled={shownPage === lastPage} onClick={() => { if (shownPage + 1 === lastPage) focusAfterPage.current = 'previous'; setPage(shownPage + 1); }}>Next queue page</button>
      {currentIndex >= 0 && currentIndex < items.length && currentPage !== shownPage && <button onClick={() => { focusAfterPage.current = currentPage === 0 ? 'next' : 'previous'; setPage(currentPage); }}>Show current song</button>}
    </nav>}
    <ol aria-label={label} start={start + 1}>{items.slice(start, start + PAGE_SIZE).map((item, offset) => {
      const current = start + offset === currentIndex;
      const details = queueDetails(item);
      return <li key={`${item.position}-${item.mediaItemId}`} aria-current={current ? 'true' : undefined}><span>{item.title}{current ? ' · Current track' : ''}</span>{details && <small className="queue-track-details">{details}</small>}{onSelect&&<button disabled={busy} aria-label={`Play ${item.title}`} onClick={()=>onSelect(item)}>Play</button>}</li>;
    })}</ol>
  </>;
}
