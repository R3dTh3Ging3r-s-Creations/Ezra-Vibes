import { Link } from 'react-router-dom';
import type { ArtistSummary } from './music-api';

export function ArtistCatalogCard({artist}: {artist: ArtistSummary}) {
  return <li className="catalog-artist-tile">
    <Link className="catalog-album-card catalog-artist-card" data-catalog-page-item={artist.id} to={'?artistId='+encodeURIComponent(artist.id)}>
      <span className="catalog-artist-placeholder" aria-hidden="true">
        <svg viewBox="0 0 80 80" focusable="false"><circle cx="40" cy="29" r="12"/><path d="M18 61c2-10 11-16 22-16s20 6 22 16"/></svg>
      </span>
      <span className="catalog-album-copy"><strong>{artist.name}</strong></span>
    </Link>
  </li>;
}
