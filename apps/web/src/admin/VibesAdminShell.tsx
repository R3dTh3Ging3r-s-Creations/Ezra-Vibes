import BookReview from './BookReview';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, Navigate, NavLink, useLocation } from 'react-router-dom';
import type { Principal } from '../app/local-account-api';
import { availableSections, sections, sectionPath } from './vibes-admin-sections';
import LocalAccounts from './LocalAccounts';
import SongIdentification from './SongIdentification';
import {ownerScope} from './owner-observation';
import AccountActivity from './AccountActivity';
import VibesServiceStatus from './VibesServiceStatus';
import CatalogAdminSection from './CatalogAdminSection';
import LibraryAdminSection from './LibraryAdminSection';
import './vibes-admin-shell.css';

export default function VibesAdminShell({user}: {user: Principal}) {
  const {pathname} = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const content = useRef<HTMLElement>(null);
  const enabled = availableSections(user);
  const selected = sections.find(section => sectionPath(section.id) === pathname);
  const visible = selected && enabled.some(section => section.id === selected.id);

  useLayoutEffect(() => {
    setMenuOpen(false);
    const heading = content.current?.querySelector<HTMLElement>('h1,h2');
    if (heading) {heading.tabIndex = -1; heading.focus({preventScroll: true});}
  }, [pathname, visible]);

  if (pathname === '/admin' && enabled.length) return <Navigate replace to={sectionPath(enabled[0].id)} />;
  let page;
  if (!selected) {
    page = <><h1>{pathname === '/admin' ? 'No administration sections available' : 'Page not found'}</h1><Link to="/music">Back to music</Link></>;
  } else if (!visible) {
    page = <><h1>{selected.title}</h1><p>This section is unavailable on this server.</p><Link to={enabled.length ? '/admin' : '/music'}>{enabled.length ? 'Available sections' : 'Back to music'}</Link></>;
  } else {
    switch (selected.id) {
      case 'accounts': page = <LocalAccounts user={user}/>; break;
      case 'identification': page = <SongIdentification key={ownerScope(user)}/>; break;
      case 'book-review': page = <BookReview key={ownerScope(user)}/>; break;
      case 'account-activity': page = <AccountActivity user={user}/>; break;
      case 'service-status': page = <VibesServiceStatus user={user}/>; break;
      default: page = selected.group === 'Catalog'
        ? <CatalogAdminSection user={user} section={selected.id}/>
        : <LibraryAdminSection user={user} section={selected.id}/>;
    }
  }
  return <div className="vibes-owner">
    <header className="vibes-owner-head"><strong>Vibes administration</strong><Link to="/music">Back to music</Link></header>
    <div className="vibes-owner-frame">
      <aside aria-label="Section navigation">
        <button className="vibes-section-toggle" aria-expanded={menuOpen} aria-controls="owner-sections" onClick={() => setMenuOpen(!menuOpen)}>Sections <span aria-hidden="true">{menuOpen ? '−' : '+'}</span></button>
        <nav id="owner-sections" aria-label="Administration" data-open={menuOpen}>
          {(['People','Library','Catalog','System'] as const).map(group => {
            const items = enabled.filter(section => section.group === group);
            return items.length > 0 && <div key={group}><p>{group}</p>{items.map(item =>
              <NavLink key={item.id} to={sectionPath(item.id)} end onClick={() => setMenuOpen(false)}>{item.title}</NavLink>
            )}</div>;
          })}
        </nav>
      </aside>
      <section key={pathname} ref={content} className="vibes-owner-work" aria-label={selected?.title || 'Administration'}>{page}</section>
    </div>
  </div>;
}
