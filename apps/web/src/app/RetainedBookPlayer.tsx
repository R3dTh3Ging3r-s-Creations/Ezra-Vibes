import { useEffect, useState } from 'react';
import { useLocation, useMatch } from 'react-router-dom';
import { usePlayback } from '../music/PlaybackProvider';
import { BookDetail } from '../audiobooks/BookDetail';

export function RetainedBookPlayer() {
  const location = useLocation(), match = useMatch('/audiobooks/:id');
  const { memberAccess,retainedAudiobookOwner } = usePlayback();
  const [lastBook, setLastBook] = useState<{ id: string; profile: string } | null>(null);
  const profile = memberAccess?.session?.profileId ?? null;
  const lifetimeProfile=profile??retainedAudiobookOwner;
  const currentBook = match?.params.id==='downloads'?null:match?.params.id??null;
  const authorized = !!profile && memberAccess?.path === location.pathname;
  useEffect(() => { if (lastBook && lastBook.profile !== lifetimeProfile) setLastBook(null); }, [lastBook, lifetimeProfile]);
  useEffect(() => { if (currentBook && authorized && profile) setLastBook({ id: currentBook, profile }); }, [currentBook, authorized, profile]);
  const retainedBook = currentBook && authorized ? currentBook : lastBook?.profile === lifetimeProfile ? lastBook.id : null;
  return lifetimeProfile && retainedBook && <div hidden={!authorized || currentBook !== retainedBook} inert={!authorized || currentBook !== retainedBook}><BookDetail key={`${lifetimeProfile}:${retainedBook}`} bookId={retainedBook} isOpen={!!authorized&&currentBook === retainedBook} ownerProfile={lifetimeProfile} verified={authorized&&profile===lifetimeProfile} /></div>;
}
