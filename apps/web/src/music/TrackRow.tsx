import type { ReactNode } from 'react';
import { Artwork } from './Artwork';
import { Icon } from './Icon';
import { Link } from 'react-router-dom';
import type { TrackSummary } from './music-api';
export function TrackRow({ track, onAdd, onPlay, onEdit, versions, versionLabel }: { track: TrackSummary; onAdd: (track: TrackSummary) => void; onPlay?: (track: TrackSummary) => void; onEdit?: (track:TrackSummary)=>void; versions?: ReactNode; versionLabel?: {number: number; duration: string | null} }) {
  const duration = track.durationSeconds;
  const actionTitle = versionLabel ? track.title + ', version ' + versionLabel.number : track.title;
  return <li className={versions ? 'catalog-track catalog-track-with-versions' : 'catalog-track'} data-track-row data-catalog-page-item={track.id} tabIndex={-1}>
    <Artwork key={track.artworkReference?.startsWith('managed-local:')?track.artworkReference:undefined} title={track.title} artist={track.artist} src={track.artworkReference ? `/api/media/${encodeURIComponent(track.id)}/artwork` : undefined} className="catalog-art" />
    <div className="catalog-track-info"><strong>{track.title}</strong><div>
      {track.artistId ? <Link to={`?artistId=${encodeURIComponent(track.artistId)}`}>{track.artist || 'Unknown artist'}</Link> : track.artist || 'Unknown artist'} · {' '}
      {track.albumId ? <Link to={`?albumId=${encodeURIComponent(track.albumId)}`}>{track.album || 'Unknown album'}</Link> : 'Unknown album'}
    </div>{versionLabel && <span className="catalog-version-label">Version {versionLabel.number}{versionLabel.duration && ' · ' + versionLabel.duration}</span>}</div>
    {!versionLabel && <span className="catalog-duration">{duration != null ? `${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, '0')}` : '—'}</span>}
    <button aria-label={`Play ${actionTitle}`} disabled={!onPlay} title={!onPlay ? 'Direct playback is being added' : undefined} onClick={() => onPlay?.(track)}><Icon name="play" /></button>
    <button aria-label={`Add ${actionTitle} to playlist`} onClick={() => onAdd(track)}><Icon name="plus" /></button>
    {onEdit&&<button data-edit-track-id={track.id} aria-label={`Edit title for ${actionTitle}`} title="Edit title" onClick={()=>onEdit(track)}><Icon name="edit" /></button>}
    {versions}
  </li>;
}
