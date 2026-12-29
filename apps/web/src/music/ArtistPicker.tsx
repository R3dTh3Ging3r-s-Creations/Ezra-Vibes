import { Icon } from './Icon';
import { useState } from 'react';
import { browseArtists, type ArtistSummary } from './music-api';
import { useCatalogPage, useDebouncedSearch } from './useCatalogPage';
import {usePlayback} from './PlaybackProvider';
export function ArtistPicker({ selected, onSelect, play = false, busy = false }: { play?: boolean; busy?: boolean; selected: ArtistSummary | null; onSelect: (artist: ArtistSummary) => void }) {
  const [input, setInput] = useState(''); const search = useDebouncedSearch(input);
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  const page = useCatalogPage(browseArtists, { search,profileId });
  return <section aria-label="Choose station artist">
    <label>Search station artists<input maxLength={200} value={input} onChange={event => setInput(event.target.value)} /></label>
    {selected && <p>Selected artist: <strong>{selected.name}</strong></p>}
    <ul className="catalog-picker">{page.items.map(artist => <li key={artist.id}><button type="button" aria-pressed={play ? undefined : artist.id === selected?.id}
      disabled={busy || input !== search} aria-label={play ? 'Play ' + artist.name + ' station' : undefined}
      onClick={() => onSelect(artist)}>{play && <Icon name="play" />}{artist.name}</button></li>)}</ul>
    {page.loading && <p role="status">Loading station artists…</p>}
    {page.error && <p role="alert">{page.error} <button type="button" onClick={page.retry}>Retry station artists</button></p>}
    {!page.loading && !page.error && !page.items.length && <p>No station artists found.</p>}
    {page.nextCursor && <button type="button" disabled={page.loading} onClick={page.more}>Load more station artists</button>}
  </section>;
}
