import { useRef, useState } from 'react';
import './BookCover.css';

type Jacket = { id: string; title: string; author?: string | null };

function PrintedTitle({book}: {book: Jacket}) {
  const tone = Array.from(book.id).reduce((h,c) => (31*h+c.charCodeAt(0))>>>0, 0) % 6;
  const size = book.title.length > 50 ? 'small' : book.title.length > 24 ? 'medium' : 'large';
  return <span className={'jacket-print jacket-tone-'+tone} aria-hidden="true">
    <span className={'jacket-type jacket-'+size}>{book.title}</span>
    {book.author && <span className="jacket-author">{book.author}</span>}
    <span className="jacket-landscape"/>
  </span>;
}

function JacketImage({book, lazy}: {book: Jacket; lazy: boolean}) {
  const [state,setState] = useState<'loading'|'ready'|'missing'>('loading');
  return <span className="book-jacket" data-image={state}>
    {state !== 'ready' && <PrintedTitle book={book}/>}
    {state !== 'missing' && <img src={'/api/audiobooks/'+encodeURIComponent(book.id)+'/artwork'}
      alt={lazy ? '' : 'Cover for '+book.title} loading={lazy ? 'lazy' : 'eager'} decoding="async"
      onLoad={()=>setState('ready')} onError={()=>setState('missing')}/>}
  </span>;
}

export function BookCover({book, placement='shelf'}: {book: Jacket; placement?: 'shelf'|'player'|'detail'}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const jacket = <JacketImage key={book.id} book={book} lazy={placement==='shelf'}/>;
  if (placement==='shelf') return <span className="audiobook-cover" aria-hidden="true">{jacket}</span>;
  if (placement==='player') return <span className="artwork player-jacket">{jacket}</span>;
  return <div className="audiobook-detail-cover">
    <button type="button" className="jacket-enlarge" aria-haspopup="dialog" aria-label={'Enlarge cover for '+book.title}
      onClick={()=>dialog.current?.showModal()}>
      {jacket}
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="10" cy="10" r="7"/><path d="m15 15 6 6M6 10h8M10 6v8"/>
      </svg>
    </button>
    <dialog key={book.id} ref={dialog} className="jacket-dialog" aria-label={'Book cover for '+book.title}
      onClick={event=>{if (event.target===event.currentTarget) dialog.current?.close();}}>
      <form method="dialog"><strong>{book.title}</strong><button type="submit">Close</button></form>
      {jacket}
    </dialog>
  </div>;
}
