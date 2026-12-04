import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { profileMusicRequest, type Playlist, type PlaylistSummary } from './music-api';
import {usePlayback} from './PlaybackProvider';

export function PlaylistEditor({ playlist, onChange, onDelete, onError, onPlay }: {
  playlist: Playlist;
  onChange: (value: Playlist) => void;
  onDelete: () => void;
  onError: (message: string) => void;
  onPlay: (index: number) => void;
}) {
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  const [name, setName] = useState(playlist.name), [busy, setBusy] = useState(false);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const query = search.trim().toLowerCase();
  const indexedSongs = useMemo(() => playlist.items.map((item, index) => ({item, index})), [playlist.items]);
  const matches = useMemo(() => query ? indexedSongs.filter(({item}) =>
    [item.title, item.artist, item.album].some(value => value?.toLowerCase().includes(query))) : indexedSongs, [indexedSongs, query]);
  function changeSearch(value: string) { setSearch(value); setPage(0); }
  const songsHeading = useRef<HTMLHeadingElement>(null);
  const previousPage = useRef<HTMLButtonElement>(null), nextPage = useRef<HTMLButtonElement>(null);
  const pageSize = 50, lastPage = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
  const shownPage = Math.min(page, lastPage), start = shownPage * pageSize;
  const focusAfterPage = useRef<'previous' | 'next' | null>(null);
  const removeButtons = useRef(new Map<string,HTMLButtonElement>());
  const focusAfterRemoval = useRef<{items:Playlist['items'];index:number}|null>(null);
  useLayoutEffect(()=>{
    const pending=focusAfterRemoval.current;
    if(busy||!pending)return;
    focusAfterRemoval.current=null;
    if(playlist.items!==pending.items||document.activeElement!==songsHeading.current||!playlist.items.length)return;
    const lastVisible=Math.min(start+pageSize,playlist.items.length)-1;
    const target=playlist.items[Math.min(Math.max(pending.index,start),lastVisible)];
    if(target)removeButtons.current.get(target.id)?.focus();
  },[busy,playlist.items,start]);
  useLayoutEffect(() => {
    if (focusAfterPage.current === 'previous') previousPage.current?.focus();
    if (focusAfterPage.current === 'next') nextPage.current?.focus();
    focusAfterPage.current = null;
  }, [shownPage]);
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const item of playlist.items) result.set(item.mediaItemId, (result.get(item.mediaItemId) ?? 0) + 1);
    return result;
  }, [playlist.items]);
  const confirmation = useRef<HTMLDialogElement>(null), deleteButton = useRef<HTMLButtonElement>(null), cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const [deleteError, setDeleteError] = useState('');
  useEffect(() => { setName(playlist.name); }, [playlist.name]);
  function closeDelete() { confirmation.current?.close(); deleteButton.current?.focus(); }
  async function edit(path: string, method: string, body?: object, removalIndex?: number) {
    setBusy(true);
    try {
      const result = await profileMusicRequest<Playlist | PlaylistSummary>(profileId,`/api/music/playlists/${playlist.id}${path}`, {
        method, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if(removalIndex!==undefined&&'items' in result)focusAfterRemoval.current={items:result.items,index:removalIndex};
      onChange('items' in result ? result : { ...playlist, ...result });
    } catch (error) { onError((error as Error).message); }
    finally { setBusy(false); }
  }
  async function removePlaylist() {
    setBusy(true);
    try {
      await profileMusicRequest(profileId,`/api/music/playlists/${playlist.id}`, { method: 'DELETE' });
      onDelete();
    } catch (error) { setDeleteError((error as Error).message); }
    finally { setBusy(false); }
  }
  function move(index: number, direction: number) {
    const expectedItemIds = playlist.items.map(item => item.id), itemIds = [...expectedItemIds];
    [itemIds[index], itemIds[index + direction]] = [itemIds[index + direction], itemIds[index]];
    songsHeading.current?.focus();
    void edit('/items/order', 'PUT', { itemIds, expectedItemIds });
  }
  return <>
    <form className="admin-form" onSubmit={event => { event.preventDefault(); void edit('', 'PATCH', { name }); }}>
      <label>Playlist name<input required maxLength={200} value={name} onChange={event => setName(event.target.value)} /></label>
      <button disabled={busy || !name.trim()}>Rename playlist</button>
    </form>
    <h2 ref={songsHeading} tabIndex={-1}>Playlist songs</h2>
    {playlist.items.length > 0 && <div className="admin-form">
      <label>Search this playlist<input ref={searchInput} type="search" value={search} maxLength={200}
        onChange={event => changeSearch(event.target.value)} placeholder="Song, artist or album" /></label>
      {search && <button type="button" onClick={() => { searchInput.current?.focus(); changeSearch(''); }}>Clear playlist search</button>}
      {query && <><p role="status">{matches.length.toLocaleString()} matching {matches.length === 1 ? 'song' : 'songs'}</p>
        <p>Clear search to reorder or remove songs.</p></>}
    </div>}
    {matches.length > pageSize && <nav aria-label="Playlist pages">
      <p aria-live="polite">Songs {start + 1}–{Math.min(start + pageSize, matches.length)} of {matches.length}</p>
      <button ref={previousPage} disabled={shownPage === 0} onClick={() => { if (shownPage === 1) focusAfterPage.current = 'next'; setPage(shownPage - 1); }}>Previous playlist page</button>
      <button ref={nextPage} disabled={shownPage === lastPage} onClick={() => { if (shownPage + 1 === lastPage) focusAfterPage.current = 'previous'; setPage(shownPage + 1); }}>Next playlist page</button>
    </nav>}
    <ol className="music-tracks" start={start + 1}>{matches.slice(start, start + pageSize).map(({item, index}) => { const context = [item.artist, item.album].filter(Boolean).join(' · '); return <li key={item.id} value={index + 1} className="admin-card">
      <h2>{item.title}</h2>
      {context && <p>{context}</p>}
      {item.availability !== 'ready' && <p>Unavailable</p>}
      {(counts.get(item.mediaItemId) ?? 0) > 1 && <p>Duplicate song</p>}
      <div className="admin-actions">
        <button disabled={busy || item.availability !== 'ready'} aria-label={`Play ${item.title}`} onClick={() => onPlay(index)}>Play song</button>
        <button disabled={busy || Boolean(query) || index === 0} onClick={() => move(index, -1)} aria-label={`Move ${item.title} up`}>Move up</button>
        <button disabled={busy || Boolean(query) || index === playlist.items.length - 1} onClick={() => move(index, 1)} aria-label={`Move ${item.title} down`}>Move down</button>
        <button ref={node=>{if(node)removeButtons.current.set(item.id,node);else removeButtons.current.delete(item.id);}} disabled={busy || Boolean(query)} onClick={event => {
          // Hold an enabled focus target while a keyboard/SR removal is saved.
          // Continue at the adjacent row only if the person has not moved focus.
          songsHeading.current?.focus();
          void edit(`/items/${item.id}`, 'DELETE',undefined,event.detail===0?index:undefined);
        }} aria-label={`Remove ${item.title}`}>Remove</button>
      </div>
    </li>; })}</ol>
    {query && !matches.length && <p>No songs match this search.</p>}
    {!playlist.items.length && <p>This playlist is empty. Add songs from the music library.</p>}
    <button ref={deleteButton} className="danger" disabled={busy} onClick={() => { setDeleteError(''); confirmation.current?.showModal(); cancelDeleteButton.current?.focus(); }}>Delete playlist</button>
    <dialog ref={confirmation} aria-labelledby="delete-playlist-title" onCancel={event => { event.preventDefault(); if (!busy) closeDelete(); }}>
      <h2 id="delete-playlist-title">Delete {playlist.name}?</h2>
      <p>This permanently deletes your private playlist and its entries.</p>
      {deleteError && <p role="alert">{deleteError}</p>}
      <button ref={cancelDeleteButton} type="button" disabled={busy} onClick={closeDelete}>Cancel</button>
      <button type="button" disabled={busy} onClick={() => void removePlaylist()}>Delete permanently</button>
    </dialog>
  </>;
}
