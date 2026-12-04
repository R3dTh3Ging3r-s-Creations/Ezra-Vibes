import { Artwork } from './Artwork';
import type { AlbumSummary, TrackSummary } from './music-api';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const scannedReference = /^embedded-sha256:[0-9a-f]{64}$/;

// Use a representative cover from already loaded matching album tracks.
// The private media endpoint, not the scanned hint, verifies the bytes.
export function AlbumDetailArtwork({ album, tracks }: { album: AlbumSummary; tracks: readonly TrackSummary[] }) {
  const cover = tracks.find(track => track.albumId === album.id && track.availability === 'ready'
    && typeof track.id === 'string' && uuid.test(track.id)
    && typeof track.artworkReference === 'string' && scannedReference.test(track.artworkReference));
  const src = cover ? `/api/media/${encodeURIComponent(cover.id)}/artwork` : undefined;
  return <Artwork title={album.title} artist={album.artist} src={src} className="catalog-art album-detail-cover" />;
}
