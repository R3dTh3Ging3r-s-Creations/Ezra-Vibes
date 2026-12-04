import type {Pool} from 'pg';
import type {LibraryRoot} from '../library/scanner.js';
import type {MusicArtworkService} from './music-artwork.js';
import {albumCoverHints,readGuardedAlbumCover} from './album-cover-candidate.js';

export interface AlbumGridCoverRuntime {
 hints(ids:readonly string[]):Promise<ReadonlyMap<string,string>>;
 read(albumId:string,trackId:string):ReturnType<MusicArtworkService['get']>;
}

export function albumGridCoverRuntime(pool:Pool,environment:NodeJS.ProcessEnv,hasMembers:boolean,
 roots:readonly LibraryRoot[]|undefined,artwork:MusicArtworkService|undefined):AlbumGridCoverRuntime|undefined {
 if(environment.MEDIA_ALBUM_GRID_COVERS!=='true'||!hasMembers||!roots?.some(root=>root.kind==='track'&&root.purpose==='library')||!artwork)
  return undefined;
 return {
  async hints(ids){return new Map((await albumCoverHints(pool,ids)).flatMap(row=>row.trackId?[[row.albumId,row.trackId]]:[]));},
  read(album,track){return artwork.getForAlbum(album,track,()=>readGuardedAlbumCover(pool,roots,album,track));},
 };
}
