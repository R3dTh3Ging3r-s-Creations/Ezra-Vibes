import { useEffect, useState, useRef, lazy, Suspense } from 'react';
import { Link, NavLink, useLocation, useNavigationType } from 'react-router-dom';
import { RetainedBookPlayer } from './RetainedBookPlayer';
import { GuestMusicRoutes } from './GuestMusicRoutes';
import { AppRoutes } from './AppRoutes';
import { PlaybackProvider, usePlayback } from '../music/PlaybackProvider';
import { NowPlayingBar } from '../music/NowPlayingBar';
import { AudioVisualizerTargets } from '../music/AudioVisualizerTargets';
import { memberUploadsEnabled } from '../uploads/member-upload-feature';
import { Icon } from '../music/Icon';
import './shell-navigation.css';
import {AccountBoundary,AccountMenu} from './AccountBoundary';
import {localAccounts,type Principal} from './local-account-api';
const VibesAdminShell=lazy(()=>import('../admin/VibesAdminShell'));
const guest = import.meta.env.MODE === 'guest';
export function App() {
  const shell=(user?:Principal)=><PlaybackProvider localSession={user}><AudioVisualizerTargets><AppShell user={user}/></AudioVisualizerTargets></PlaybackProvider>;
  return localAccounts ? <AccountBoundary>{shell}</AccountBoundary> : shell();
}
function AppShell({user}:{user?:Principal}) {
  const { memberAccess } = usePlayback(); const location = useLocation();
  const navigation = useRef<HTMLElement>(null);
  const [searchActivation, setSearchActivation] = useState(0);
  const musicView = new URLSearchParams(location.search).get('view');
  const navigationType = useNavigationType();
  const selection = new URLSearchParams(location.search);
  const detail = selection.get('albumId') ?? selection.get('artistId');
  useEffect(() => {
    if (guest && navigationType === 'PUSH' && !location.hash) window.scrollTo(0, 0);
  }, [location.pathname, musicView, detail, navigationType]);
  const searchCurrent = location.pathname === '/music' && musicView === 'songs';
  const libraryCurrent = (location.pathname === '/music' && musicView === 'playlists') || (guest && location.pathname.startsWith('/music/playlists/'));
  const stationCurrent = location.pathname.startsWith('/music/stations') || (guest && location.pathname === '/music' && musicView === 'stations');
  const homeCurrent = guest
    ? location.pathname.startsWith('/music') && !searchCurrent && !libraryCurrent && !stationCurrent
    : location.pathname === '/music' && !location.search;
  useEffect(() => {
    if (!navigation.current) return;
    const observer = new ResizeObserver(entries => document.documentElement.style.setProperty('--navigation-height', `${entries[0].borderBoxSize[0].blockSize}px`));
    observer.observe(navigation.current);
    return () => { observer.disconnect(); document.documentElement.style.removeProperty('--navigation-height'); };
  }, []);
  useEffect(() => {
    if (location.pathname !== '/music' || location.hash !== '#music-search') return;
    const focusSearch = () => { const input = document.getElementById('music-search'); if (!input) return false; input.focus({ preventScroll: true }); input.scrollIntoView({ block: 'center' }); return true; };
    if (focusSearch()) return;
    const observer = new MutationObserver(() => { if (focusSearch()) observer.disconnect(); });
    observer.observe(document.getElementById('main-content')!, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [location.key, location.pathname, location.hash, searchActivation, memberAccess]);
  const [appearance, setAppearance] = useState(() => { try { return localStorage.getItem('music-appearance') || 'system'; } catch { return 'system'; } });
  useEffect(() => { document.documentElement.dataset.appearance = appearance; try { localStorage.setItem('music-appearance', appearance); } catch {} }, [appearance]);
  let page = <GuestMusicRoutes />;
  if (user && location.pathname === '/account') page = <AccountMenu user={user} />;
  if (user && (location.pathname === '/admin' || location.pathname.startsWith('/admin/'))) {
    page = user.canManageAccounts
      ? <Suspense fallback={<p role="status">Opening administration…</p>}><VibesAdminShell user={user}/></Suspense>
      : <section><h1>Access denied</h1><Link to="/music">Back to music</Link></section>;
  }
  return <div className={guest ? "app-shell guest-shell" : "app-shell"}>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <header className="app-rail"><Link to="/music" className="brand" aria-label="Ezra Vibes home"><Icon name="wave" /><span>Vibes</span></Link>
      <nav ref={navigation} aria-label="Main navigation">
        <Link className={homeCurrent ? 'active' : ''} aria-current={homeCurrent ? 'page' : undefined} to="/music"><Icon name={guest ? 'wave' : 'home'} />{guest ? 'Music' : 'Home'}</Link>
        {guest && <NavLink to="/audiobooks"><Icon name="book" />Audiobooks</NavLink>}
        <Link className={searchCurrent ? 'active' : ''} aria-current={searchCurrent ? 'page' : undefined} onClick={() => setSearchActivation(value => value + 1)} to="/music?view=songs#music-search"><Icon name="search" />Search</Link>
        <Link className={libraryCurrent ? 'active' : ''} aria-current={libraryCurrent ? 'page' : undefined} to="/music?view=playlists"><Icon name="library" />{guest ? 'Playlists' : 'Your library'}</Link>
        <Link className={stationCurrent ? 'active' : ''} aria-current={stationCurrent ? 'page' : undefined} to={guest ? "/music?view=stations" : "/music/stations"}><Icon name="station" />Stations</Link>
      </nav>
      {!guest && <nav className="media-navigation" aria-label="Media sections"><Link to="/music">Music</Link><NavLink aria-label="Podcasts" to="/podcasts">Podcasts</NavLink><NavLink aria-label="Audiobooks" to="/audiobooks">Audiobooks</NavLink>{memberUploadsEnabled && memberAccess?.path === location.pathname && memberAccess.session && <NavLink to="/uploads">Upload</NavLink>}{memberAccess?.path === location.pathname && memberAccess.session?.role === 'admin' && <NavLink to="/admin">Admin</NavLink>}</nav>}
      <label className="appearance-control">{guest && <Icon name="appearance" />}<span>Appearance</span><select aria-label="Appearance" value={appearance} onChange={event => setAppearance(event.target.value)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
      {user&&<Link className="vibes-account-link" to="/account">Account</Link>}
      <p className="member-note">{guest ? (user?.username || 'Listening as a guest') : <>Your personal listening space.<br />Access through Members.</>}</p>
    </header>
    <main id="main-content" tabIndex={-1}>{guest ? <>{page}<RetainedBookPlayer /></> : <AppRoutes />}</main><NowPlayingBar />
  </div>;
}
