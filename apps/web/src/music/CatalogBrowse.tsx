import { useCatalogRevision } from '../api/useCatalogRevision';
import { ArtistStationAction } from './StationHub';
import { Icon } from './Icon';
import { AlbumGridCover } from './AlbumGridCover';
import { AlbumDetailArtwork } from './AlbumDetailArtwork';
import { ArtistCatalogCard } from './ArtistCatalogCard';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import { browseAlbums, browseArtists, browseTracks, profileMusicRequest, type AlbumSummary, type ArtistSummary, type TrackSummary } from './music-api';
import { useCatalogPage, useDebouncedSearch } from './useCatalogPage';
import { TrackRow } from './TrackRow';
import { groupTrackVersions, trackVersionDuration } from './track-versions';
import { usePlayback } from './PlaybackProvider';
import { EditTrackTitle } from './EditTrackTitle';
import {managedAdminMode} from '../admin/managed-admin-mode';
import {canEditSharedMetadata} from '../admin/shared-metadata-access';
const hosted = import.meta.env.MODE === 'guest';

function QueueActions({ tracks, partial }: { tracks: TrackSummary[]; partial: boolean }) {
  const { playQueue } = usePlayback();
  if (tracks.length < 2) return null;
  function shuffle() {
    const mixed = [...tracks];
    for (let i = mixed.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [mixed[i], mixed[j]] = [mixed[j]!, mixed[i]!];
    }
    playQueue(mixed);
  }
  return <div className="queue-actions">
    <button onClick={() => playQueue(tracks)}><Icon name="play" />Play {partial ? 'shown' : 'all'}</button>
    <button onClick={shuffle}>Shuffle {partial ? 'shown' : 'all'}</button>
    <span>{tracks.length} songs</span>
  </div>;
}

function PageStatus({ page, label, context }: {
 page:{loading:boolean;error:string;nextCursor:string|null;items:readonly {id:string}[];retry:()=>void;more:()=>void};
 label:string;context:string;
}){
 const requestFocus=useRef<{context:string;trigger:HTMLButtonElement;region:HTMLElement;before:Set<string>}|null>(null);
 function activate(trigger:HTMLButtonElement,action:()=>void){
  if(page.loading||requestFocus.current)return;
  const region=trigger.closest('section');
  if(region&&document.activeElement===trigger){
   requestFocus.current={context,trigger,region,before:new Set(page.items.map(item=>item.id))};
  }
  action();
 }
 useLayoutEffect(()=>{
  const pending=requestFocus.current;
  if(!pending)return;
  if(pending.context!==context||!pending.region.isConnected){requestFocus.current=null;return;}
  if(page.loading)return;
  requestFocus.current=null;
  const {trigger,region,before}=pending;
  // Don't move the user's focus if they left this action while awaiting data.
  if(document.activeElement!==trigger&&(trigger.isConnected||document.activeElement!==document.body))return;
  const first=page.items.find(item=>!before.has(item.id));
  const row=first&&region.querySelector<HTMLElement>('[data-catalog-page-item="'+CSS.escape(first.id)+'"]');
  const result=row?(row.closest('details:not([open])')?.querySelector<HTMLElement>('summary')??row):null;
  const retry=page.error&&region.querySelector<HTMLElement>('[data-catalog-page-retry]');
  if(retry)retry.focus();
  else if(result)result.focus();
  else if(!trigger.isConnected)region.querySelector<HTMLElement>('[data-catalog-page-heading]')?.focus();
 },[context,page.items,page.loading,page.error]);
 return <>
  {page.loading&&<p role="status">Loading {label}…</p>}
  {page.error&&<p role="alert">{page.error} <button data-catalog-page-retry type="button" onClick={event=>activate(event.currentTarget,page.retry)}>Retry {label}</button></p>}
  {!page.loading&&!page.error&&!page.items.length&&<p>No {label} found.</p>}
  {page.nextCursor&&<button type="button" aria-disabled={page.loading||undefined} onClick={event=>activate(event.currentTarget,page.more)}>Load more {label}</button>}
 </>;
}
type AlbumReturn={key:string;profile:string;id:string;attempts:number};
type CatalogBrowseProps = { onAdd: (track: TrackSummary) => void; onPlay?: (track: TrackSummary) => void; playlists: ReactNode; homePlaylists?: ReactNode; stations?: ReactNode };
export function CatalogBrowse(props: CatalogBrowseProps) {
  const [params] = useSearchParams();
  // A detail is a fresh browse context, independent of the preceding global search.
  const {memberAccess}=usePlayback();
  const detailKey = JSON.stringify([memberAccess?.session?.profileId, params.get('artistId'), params.get('albumId')]);
  const albumReturn=useRef<AlbumReturn|null>(null);
  return <CatalogPanel key={detailKey} {...props} albumReturn={albumReturn} />;
}
function CatalogPanel({ onAdd, onPlay, playlists, homePlaylists, stations,albumReturn }: CatalogBrowseProps & {albumReturn:{current:AlbumReturn|null}}) {
  const {memberAccess,updateTrackTitle,playQueue}=usePlayback();const profileId=memberAccess?.session?.profileId??'';const albumGridCovers=memberAccess?.path==='/music'?memberAccess.session?.albumGridCovers:undefined;const adminProfile=memberAccess?.session?.role==='admin'?memberAccess.session.profileId:null;
  const musicTitleVersion=adminProfile&&memberAccess?.session?.musicTitleEditorVersion===1?1:undefined;
  const canEditTitle=import.meta.env.MODE !== 'guest' && canEditSharedMetadata({session:memberAccess?.session,kind:'music',managedDeployment:managedAdminMode(memberAccess?.session)});
  const [editSelection,setEditing]=useState<{track:TrackSummary;profile:string;version:1|undefined}|null>(null);
  const editing=canEditTitle&&editSelection&&editSelection.profile===adminProfile&&editSelection.version===musicTitleVersion?editSelection.track:null;
  const [metadataMessage,setMetadataMessage]=useState('');
  const focusAfterSave=useRef<string|null>(null),sawRefresh=useRef(false);
  useEffect(()=>{setEditing(null);},[adminProfile,musicTitleVersion,canEditTitle]);
  const location=useLocation(),navigation=useNavigationType();
  const [params] = useSearchParams(); const view = params.get('view') || 'songs';
  const artistId = params.get('artistId') || '', albumId = params.get('albumId') || '';
  const [input, setInput] = useState('');
  const search = useDebouncedSearch(input);
  const [, setParams] = useSearchParams();
  const query = hosted ? params.get('q')?.slice(0, 200) ?? '' : '';
  useEffect(() => { if (hosted) setInput(query); }, [query, view]);
  function updateSearch(value: string) {
    setInput(value);
    if (!hosted) return;
    const next = new URLSearchParams(params);
    if (value) next.set('q', value); else next.delete('q');
    setParams(next, { replace: true });
  }
  const [detail, setDetail] = useState<ArtistSummary | AlbumSummary | null>(null), [detailError, setDetailError] = useState(''), [revision, setRevision] = useState(0);
  const liveRevision=useCatalogRevision(profileId,'music', !!search || !!artistId || !!albumId || ['songs','artists','albums'].includes(view));
  const retryFocus=useRef<{trigger:HTMLButtonElement;profileId:string}|null>(null);
  const selectionHeading=useRef<HTMLHeadingElement|null>(null),selectionRetry=useRef<HTMLButtonElement|null>(null);
  useLayoutEffect(()=>{
    const pending=retryFocus.current;
    if(!pending)return;
    if(pending.profileId!==profileId){retryFocus.current=null;return;}
    if(!detail&&!detailError)return;
    retryFocus.current=null;
    const {trigger}=pending;
    if(document.activeElement!==trigger&&(trigger.isConnected||document.activeElement!==document.body))return;
    (detail?selectionHeading.current:selectionRetry.current)?.focus();
  },[detail,detailError,profileId]);
  useEffect(() => {
    const abort = new AbortController(); let active = true; setDetail(null); setDetailError('');
    if (artistId || albumId) profileMusicRequest<ArtistSummary | AlbumSummary>(profileId,`/api/music/${albumId ? 'albums' : 'artists'}/${encodeURIComponent(albumId || artistId)}`, { signal: abort.signal }).then(value => { if (active) setDetail(value); }).catch(error => { if (active && !abort.signal.aborted) setDetailError(error.message); });
    return () => { active = false; abort.abort(); };
  }, [artistId, albumId, revision,profileId,liveRevision]);
  const collection=albumId&&detail&&'title' in detail?detail.collection:undefined;
  const legacyDiscHeading=useRef<HTMLHeadingElement|null>(null);
  useLayoutEffect(()=>{
    if(collection&&albumId!==collection.activeEdition)legacyDiscHeading.current?.focus();
  },[albumId,collection]);
  const showingSongs = !collection && (!!search || view === 'songs' || !!artistId || !!albumId);
  const songs = useCatalogPage(browseTracks, { search, artistId, albumId,profileId }, showingSongs && !detailError,liveRevision);
  useEffect(()=>{
    if(!focusAfterSave.current)return;
    if(songs.loading){sawRefresh.current=true;return;}
    if(!sawRefresh.current)return;
    const button=Array.from(document.querySelectorAll<HTMLButtonElement>('[data-edit-track-id]')).find(item=>item.dataset.editTrackId===focusAfterSave.current);
    (button?.closest('details:not([open])')?.querySelector('summary')??button??document.getElementById('music-search'))?.focus();focusAfterSave.current=null;sawRefresh.current=false;
  },[songs.items,songs.loading]);
  const showArtists = !!search || (view === 'artists' && !artistId && !albumId), showAlbums = !!search || view === 'albums' || (!!artistId && !albumId);
  const artists = useCatalogPage(browseArtists, { search,profileId }, showArtists,liveRevision), albums = useCatalogPage(browseAlbums, { search, artistId,profileId,albumGridCovers }, showAlbums,liveRevision);
  useEffect(()=>{
    const saved=albumReturn.current;
    if(navigation!=='POP'||!saved||saved.key!==location.key||saved.profile!==profileId||!showAlbums||albums.loading)return;
    const card=Array.from(document.querySelectorAll<HTMLAnchorElement>('.catalog-album-card')).find(node=>node.dataset.catalogPageItem===saved.id);
    if(card){albumReturn.current=null;card.focus();return;}
    if(albums.nextCursor&&!albums.error&&saved.attempts<3){saved.attempts++;albums.more();}
  },[location.key,navigation,profileId,showAlbums,albums.items,albums.loading,albums.nextCursor,albums.error,albumReturn]);
  const pageContext=JSON.stringify([profileId,view,search,artistId,albumId,revision,liveRevision]);
  const versionGroups = groupTrackVersions(songs.items);
  // Preserve disc order and queue one version per collapsed song. A specific
  // version chosen by the listener takes the place of its group's first track.
  const tracks = collection ? collection.discs.flatMap(disc => disc.tracks) : versionGroups.map(group => group[0]!);
  function playFrom(track: TrackSummary) {
    if (collection) playQueue(tracks, track.id);
    else playQueue(versionGroups.map(group => group.find(item => item.id === track.id) ?? group[0]!), track.id);
  }
  const renderTrack = (track: TrackSummary, versions?: ReactNode, versionLabel?: {number: number; duration: string | null}) => <TrackRow key={track.id} track={track} versions={versions} versionLabel={versionLabel} onAdd={onAdd} onPlay={hosted ? playFrom : onPlay}
    onEdit={adminProfile&&canEditTitle ? item => setEditing({track:item,profile:adminProfile,version:musicTitleVersion}) : undefined} />;
  function refresh() { songs.refresh(); artists.refresh(); albums.refresh(); setRevision(value => value + 1); }
  return <section aria-label="Music library" className="catalog-browse">{hosted && !homePlaylists ? <h1>Your Library</h1> : <h2>Your Library</h2>}
    <label>Search music<input id="music-search" type="search" placeholder="Songs, artists and albums" value={input} maxLength={200} onChange={event => updateSearch(event.target.value)} /></label>
    {(!hosted || !input) && <nav aria-label="Library sections">{['playlists', 'artists', 'albums', 'songs', 'stations'].map(tab => <Link key={tab} aria-current={view === tab && !artistId && !albumId ? 'page' : undefined} to={`?view=${tab}`}>{tab[0]!.toUpperCase() + tab.slice(1)}</Link>)}</nav>}
    {(!hosted || !input) && homePlaylists}
    {hosted && input && <div className="result-jumps" role="group" aria-label="Jump to results">
      {['Songs','Artists','Albums'].filter(section => section === 'Songs' ? showingSongs && !detailError : section === 'Artists' ? showArtists : showAlbums).map(section => <button key={section} onClick={() => {
        const heading = document.querySelector<HTMLElement>('[aria-label="'+section.slice(0,-1)+' results"] [data-catalog-page-heading]');
        heading?.focus({preventScroll:true});
        heading?.scrollIntoView({block:'start'});
      }}>{section}</button>)}
    </div>}
    {view === 'stations' && stations}
    {(artistId || albumId) && <div className="catalog-detail"><Link to="?view=songs">All songs</Link>{!detail && !detailError && <p role="status">Loading selection…</p>}{profileId && albumId && detail && 'title' in detail && detail.id === albumId && !detailError && <AlbumDetailArtwork key={JSON.stringify([profileId,albumId])} album={detail} tracks={collection?.discs.flatMap(disc=>disc.tracks)??songs.items} />}{detail && <h3 ref={selectionHeading} tabIndex={-1}>{'name' in detail ? detail.name : collection?.title??detail.title}</h3>}{detailError && <p role="alert">{detailError} <button ref={selectionRetry} type="button" onClick={event=>{const trigger=event.currentTarget;if(document.activeElement===trigger)retryFocus.current={trigger,profileId};refresh();}}>Retry selection</button></p>}</div>}
    {hosted && artistId && detail && 'name' in detail && detail.id === artistId && !detailError &&
      <ArtistStationAction key={detail.id} artist={detail} profileId={profileId} />}
    {!hosted && <><button onClick={refresh}>Refresh catalog</button><p className="catalog-note">Pages reflect the current library. Library changes appear after a scan finishes.</p></>}
    {view === 'playlists' && (!hosted || !input) && playlists}
    {showArtists && <section aria-label="Artist results">
      <h3 data-catalog-page-heading tabIndex={-1}>Artists</h3>
      {artists.items.length > 0 && <ul className="catalog-album-grid catalog-artist-grid">{artists.items.map(artist => <ArtistCatalogCard key={artist.id} artist={artist} profileId={albumGridCovers?profileId:undefined} />)}</ul>}
      <PageStatus page={artists} label="artists" context={pageContext} />
    </section>}
    {showAlbums && <section className="catalog-albums" aria-label="Album results">
      <h3 data-catalog-page-heading tabIndex={-1}>Albums</h3>
      {albums.items.length > 0 && <ul className="catalog-album-grid">{albums.items.map(album => <li key={album.id}>
        <Link className="catalog-album-card" aria-labelledby={`catalog-album-title-${album.id}`} aria-describedby={`catalog-album-artist-${album.id}`} data-catalog-page-item={album.id} onClick={()=>{albumReturn.current={key:location.key,profile:profileId,id:album.id,attempts:0};}} to={`?albumId=${encodeURIComponent(album.id)}`}>
          <AlbumGridCover key={JSON.stringify([profileId,albumGridCovers,album.id,album.coverTrackId])} albumId={album.id} seed={album.title+' '+(album.artist??'')} trackId={albumGridCovers ? album.coverTrackId : undefined} profileId={profileId} />
          <span className="catalog-album-copy"><strong id={`catalog-album-title-${album.id}`}>{album.title}</strong><small id={`catalog-album-artist-${album.id}`}>{album.artist || 'Unknown artist'}{(album.discCount??0)>1&&<> · <span>{album.discCount} discs</span></>}{(album.editionCount??0)>1&&<> · {album.editionCount} editions</>}</small></span>
        </Link>
      </li>)}</ul>}
      <PageStatus page={albums} label="albums" context={pageContext} />
    </section>}
    {collection&&<section aria-label="Album tracklist" className="catalog-album-tracklist">
      {collection.editions.length>1&&<nav aria-label="Editions"><strong>Editions</strong>{collection.editions.map(edition=>
        <Link key={edition.id} aria-current={edition.id===collection.activeEdition?'page':undefined} to={'?albumId='+encodeURIComponent(edition.id)}>{edition.label}</Link>)}</nav>}
      {hosted && <QueueActions tracks={tracks} partial={false} />}
      {collection.discs.map(disc=><section key={disc.number} aria-labelledby={'album-disc-'+disc.number}>
        <h4 id={'album-disc-'+disc.number} tabIndex={-1} ref={disc.number===collection.focusDisc?legacyDiscHeading:undefined}>Disc {disc.number}</h4>
        <ul className="catalog-tracks">{disc.tracks.map(track=>renderTrack(track))}</ul>
      </section>)}
    </section>}
    {metadataMessage&&<p role="status">{metadataMessage}</p>}
    {showingSongs && !detailError && <section aria-label="Song results"><h3 data-catalog-page-heading tabIndex={-1}>Songs</h3>{hosted && <QueueActions tracks={tracks} partial={!!songs.nextCursor} />}{(!hosted || tracks.length < 2 || versionGroups.length < songs.items.length) && <p>{versionGroups.length} {versionGroups.length === 1 ? 'song' : 'songs'} shown{versionGroups.length < songs.items.length ? ' · ' + songs.items.length + ' versions loaded' : ''}</p>}<ul className="catalog-tracks">{versionGroups.map(group => {
      const [first, ...versions] = group;
      const label = (track:TrackSummary, index:number) => ({number:index+1,duration:trackVersionDuration(track,group)});
      if (!first || !versions.length) return first && renderTrack(first);
      return renderTrack(first,
        <details className="catalog-track-versions">
          <summary aria-label={versions.length === 1 ? '1 more version of ' + first.title : versions.length + ' more versions of ' + first.title}>
            {versions.length === 1 ? '1 more version' : versions.length + ' more versions'}
          </summary>
          <ul className="catalog-tracks">{versions.map((version,index) => renderTrack(version,undefined,label(version,index+1)))}</ul>
        </details>,label(first,0));
    })}</ul><PageStatus page={songs} label="songs" context={pageContext} /></section>}
    {hosted && (showArtists || showAlbums || showingSongs || collection) && <button className="refresh-catalog" onClick={refresh}>Refresh catalog</button>}
    {import.meta.env.MODE !== 'guest' && editing && adminProfile && <EditTrackTitle key={`${adminProfile}:${editing.id}`} track={editing} profileId={adminProfile} musicTitleVersion={musicTitleVersion} onClose={()=>setEditing(null)} onSaved={(title,warning)=>{if(title!==null)updateTrackTitle(adminProfile,editing.id,title);setMetadataMessage(warning==='restored'?'Title restored. The current player title could not refresh; reopen the track to update it.':warning==='uncertain'?'The title may have been saved. Check the refreshed catalog before trying again.':'');focusAfterSave.current=editing.id;sawRefresh.current=false;refresh();}} />}
  </section>;
}
