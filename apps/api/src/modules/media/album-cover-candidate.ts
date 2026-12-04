import type {Pool,PoolClient,QueryResultRow} from 'pg';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource,type SecureSourceOpener} from './media-delivery.js';
import {readVerifiedEmbeddedArtwork} from './music-artwork.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha=/^[a-f0-9]{64}$/;
type ReadPool=Pick<Pool,'connect'>;
export const ALBUM_COVER_LIMIT=32;
export const ALBUM_TRACK_SAMPLE=16;
export const TRACK_SOURCE_SAMPLE=12;

export const albumCoverQuery=`
 SELECT requested.album_id AS "albumId",c.id AS "trackId"
 FROM unnest($1::uuid[]) WITH ORDINALITY requested(album_id,position)
 LEFT JOIN LATERAL (
  SELECT sample.id FROM (
   SELECT m.id,m.kind,m.availability,m.content_sha256,m.metadata
   FROM media_items m WHERE m.album_id=requested.album_id
   LIMIT $2
  ) sample
  WHERE sample.kind='track' AND sample.availability='ready'
    AND sample.content_sha256 ~ '^[a-f0-9]{64}$'
    AND sample.metadata->'artwork'->0->>'reference' ~ '^embedded-sha256:[a-f0-9]{64}$'
  ORDER BY sample.id LIMIT 1
 ) c ON true
 ORDER BY requested.position`;

export const guardedAlbumCoverSourceQuery=`
 SELECT m.album_id AS "albumId",m.id AS "trackId",sample.root_id AS "rootId",
        sample.relative_path AS "relativePath",m.content_sha256 AS "contentHash",
        substring(m.metadata->'artwork'->0->>'reference' from 17) AS "artHash"
 FROM media_items m JOIN LATERAL (
  SELECT s.root_id,s.relative_path,s.present,s.content_hash
  FROM source_files s WHERE s.media_item_id=m.id
  LIMIT $4
 ) sample ON true
 WHERE m.id=$2 AND m.album_id=$1 AND m.kind='track' AND m.availability='ready'
   AND m.content_sha256 ~ '^[a-f0-9]{64}$'
   AND m.metadata->'artwork'->0->>'reference' ~ '^embedded-sha256:[a-f0-9]{64}$'
   AND sample.present AND sample.root_id=ANY($3::text[]) AND sample.content_hash=m.content_sha256
 LIMIT 1`;

export const exactAlbumCoverWitnessQuery=`
 SELECT 1 FROM source_files s JOIN media_items m ON m.id=s.media_item_id
 WHERE s.root_id=$3 AND s.relative_path=$4 AND s.present AND s.content_hash=$5
  AND m.id=$2 AND m.album_id=$1 AND m.kind='track' AND m.availability='ready'
  AND m.content_sha256=$5 AND m.metadata->'artwork'->0->>'reference'='embedded-sha256:'||$6
 LIMIT 1`;

export type AlbumCoverHint={albumId:string;trackId:string|null};
export type AlbumCoverWitness={albumId:string;trackId:string;rootId:string;relativePath:string;contentHash:string;artHash:string};

export const ALBUM_ART_READ_BUDGET_MS=120;

async function optionalRead<R extends QueryResultRow>(pool:ReadPool,sql:string,values:unknown[]):Promise<R[]> {
 let expired=false,timer:ReturnType<typeof setTimeout>|undefined;
 const task=(async()=>{
  let client:PoolClient|undefined,beginAttempted=false,discard=false;
  try {
   client=await pool.connect();
   if(expired)return [];
   beginAttempted=true;
   await client.query("BEGIN READ ONLY; SET LOCAL statement_timeout='75ms'; SET LOCAL lock_timeout='30ms'");
   if(expired)return [];
   return (await client.query<R>(sql,values)).rows;
  } catch {return [];}
  finally {
   if(client){
    try {if(beginAttempted)await client.query('ROLLBACK');}catch{discard=true;}
    client.release(discard);
   }
  }
 })();
 try {
  return await Promise.race([task,new Promise<R[]>(resolve=>{timer=setTimeout(()=>{expired=true;resolve([]);},ALBUM_ART_READ_BUDGET_MS);})]);
 } finally {if(timer)clearTimeout(timer);}
}

/** Non-authoritative hints only for rows selected by the existing album page. */
export function albumCoverHints(pool:ReadPool,selected:readonly string[]):Promise<AlbumCoverHint[]> {
 if(!selected.length||selected.length>ALBUM_COVER_LIMIT||!selected.every(id=>uuid.test(id)))return Promise.resolve([]);
 return optionalRead<AlbumCoverHint>(pool,albumCoverQuery,[[...new Set(selected.map(id=>id.toLowerCase()))],ALBUM_TRACK_SAMPLE]);
}

export async function selectGuardedAlbumCoverSource(pool:ReadPool,album:string,track:string,roots:readonly string[]):Promise<AlbumCoverWitness|null> {
 if(!uuid.test(album)||!uuid.test(track)||!roots.length||roots.length>8)return null;
 const [witness]=await optionalRead<AlbumCoverWitness>(pool,guardedAlbumCoverSourceQuery,[album,track,[...new Set(roots)],TRACK_SOURCE_SAMPLE]);
 return witness&&sha.test(witness.artHash)&&sha.test(witness.contentHash)?witness:null;
}

export async function stillExactAlbumCover(pool:ReadPool,witness:AlbumCoverWitness):Promise<boolean> {
 if(!uuid.test(witness.albumId)||!uuid.test(witness.trackId)||!sha.test(witness.contentHash)||!sha.test(witness.artHash))return false;
 return (await optionalRead(pool,exactAlbumCoverWitnessQuery,[witness.albumId,witness.trackId,witness.rootId,witness.relativePath,witness.contentHash,witness.artHash])).length===1;
}

/** Dormant: needs caller's Members admission and the existing artwork admission budget. */
export async function readGuardedAlbumCover(pool:ReadPool,roots:readonly LibraryRoot[],album:string,track:string,
 opener:SecureSourceOpener=openSecureLibrarySource):ReturnType<typeof readVerifiedEmbeddedArtwork> {
 const rootMap=new Map(roots.filter(root=>root.kind==='track'&&root.purpose==='library').map(root=>[root.id,root]));
 const witness=await selectGuardedAlbumCoverSource(pool,album,track,[...rootMap.keys()]);
 const root=witness&&rootMap.get(witness.rootId);
 if(!witness||!root)return null;
 return readVerifiedEmbeddedArtwork(root,witness.relativePath,witness.artHash,witness.contentHash,opener,
  ()=>stillExactAlbumCover(pool,witness));
}
