import { AlbumGridCover } from './AlbumGridCover';
import { Icon } from './Icon';
import { Link } from 'react-router-dom';
import type { ArtistSummary } from './music-api';
export function ArtistCatalogCard({artist, playStation, disabled, profileId=''}: {artist: ArtistSummary; profileId?:string; playStation?: () => void; disabled?: boolean}) {
  const contents = <>
      <span className="catalog-artist-placeholder" aria-hidden="true">
        <AlbumGridCover key={JSON.stringify([artist.artTrackId,artist.artAlbumId,profileId])}
              albumId={artist.artAlbumId??''} trackId={artist.artTrackId} profileId={profileId} seed={artist.name}/>
      </span>
      <span className="catalog-album-copy"><strong>{playStation && <Icon name="play" />}{artist.name}</strong></span>
    </>;
  return <li className="catalog-artist-tile">
    {playStation ? <button className="catalog-album-card catalog-artist-card" disabled={disabled}
      aria-label={'Play ' + artist.name + ' station'} onClick={playStation}>{contents}</button> :
      <Link className="catalog-album-card catalog-artist-card" data-catalog-page-item={artist.id} to={'?artistId='+encodeURIComponent(artist.id)}>{contents}</Link>}
  </li>;
}
