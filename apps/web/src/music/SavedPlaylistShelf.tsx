import type {ReactNode} from 'react';
import {Link} from 'react-router-dom';
import type {PlaylistSummary} from './music-api';
import './saved-playlist-shelf.css';

const homeLimit=6;

export function SavedPlaylistShelf({items,loading,error,onRetry,children}:{
 items:readonly PlaylistSummary[];loading:boolean;error:string;onRetry:()=>void;children:ReactNode;
}){
 const visible=items.slice(0,homeLimit);
 if (import.meta.env.MODE === 'guest' && !loading && !error && !visible.length)
   return <section className="saved-playlist-shelf" aria-label="Saved playlists">
     <details><summary>Create your first playlist</summary>{children}</details>
   </section>;
 return <section className="saved-playlist-shelf" aria-labelledby="home-saved-playlists">
  <header>
   <div><h3 id="home-saved-playlists">Saved playlists</h3><p>{import.meta.env.MODE === 'guest' ? 'Private to your listening profile.' : 'Private to your Members account.'}</p></div>
   <Link to="/music?view=playlists">All playlists</Link>
  </header>
  {loading&&<p role="status">Loading saved playlists...</p>}
  {error&&<p role="alert">Saved playlists could not load. <button type="button" onClick={onRetry}>Retry playlists</button></p>}
  {visible.length>0&&<ul className="catalog-cards">
   {visible.map(playlist=><li key={playlist.id}><Link to={`/music/playlists/${playlist.id}`}>{playlist.name}</Link></li>)}
  </ul>}
  {!loading&&!error&&visible.length===0&&<p>No playlists saved yet. Make one to get started.</p>}
  {import.meta.env.MODE === 'guest' ? <details><summary>Create a playlist</summary>{children}</details> : children}
 </section>;
}
