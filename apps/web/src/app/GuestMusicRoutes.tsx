import {localAccounts} from './local-account-api';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AudiobookLibrary } from '../audiobooks/AudiobookLibrary';
import { LibraryPage } from '../music/LibraryPage';
import { PlaylistPage } from '../music/PlaylistPage';
import { StationPage } from '../music/StationPage';
import { ListeningHistoryPage } from '../listening/ListeningHistoryPage';
import { usePlayback } from '../music/PlaybackProvider';

export function GuestMusicRoutes() {
  const { memberAccess, playTrack, refreshMembers } = usePlayback();
  const {pathname} = useLocation();
  if (!memberAccess || memberAccess.path !== pathname || memberAccess.status === 'checking') {
    return <p role="status">Opening guest listening…</p>;
  }
  if (!memberAccess.session) {
    return <section><h1>Guest listening</h1><p>Your listening session could not open.</p>
      {memberAccess.status === 'denied' ? <a href={localAccounts?'/login':'/guest/renew'}>{localAccounts?'Open sign-in':'Open a guest session'}</a> : <button onClick={() => void refreshMembers()}>Try again</button>}</section>;
  }
  return <Routes key={memberAccess.session.profileId}>
    <Route path="/" element={<Navigate to="/music" replace />} />
    <Route path="/music" element={<LibraryPage onPlayTrack={playTrack} />} />
    <Route path="/music/history" element={<ListeningHistoryPage />} />
    <Route path="/music/playlists/:id" element={<PlaylistPage />} />
    <Route path="/music/stations" element={<Navigate replace to="/music?view=stations" />} />
    <Route path="/music/stations/:id" element={<StationPage />} />
    <Route path="/audiobooks" element={<AudiobookLibrary />} />
    <Route path="/audiobooks/:id" element={null} />
    <Route path="*" element={<Link to="/music">Return to music</Link>} />
  </Routes>;
}
