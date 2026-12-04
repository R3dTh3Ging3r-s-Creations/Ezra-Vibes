import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { MusicPageQuery, MusicResource, MediaRepository } from '../../db/repositories/media-repository.js';
import { ALBUM_COVER_LIMIT } from '../media/album-cover-candidate.js';
import type { AlbumGridCoverRuntime } from '../media/album-cover-runtime.js';
import type { AlbumCollections } from './album-collections.js';
import { isUuid } from './playlists.js';

export type TrackCoverHints=(ids:readonly string[])=>Promise<ReadonlyMap<string,string>>;
export function registerMusicLibraryRoutes(app: FastifyInstance, media?: MediaRepository, coverHints?:TrackCoverHints,albumCoverHints?:AlbumGridCoverRuntime['hints'],collections?:AlbumCollections) {
  for (const resource of ['tracks', 'artists', 'albums'] as const) {
    app.get<{ Querystring: Record<string, unknown> }>(`/api/music/${resource}`, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      await app.authorization.requireMember(request);
      let query: MusicPageQuery;
      try { query = parsePage(resource, request.query); }
      catch { return reply.code(400).send({ error: 'Invalid catalog query or cursor; refresh to restart' }); }
      if (!media) return reply.code(503).send({ error: 'Music unavailable' });
      if(resource==='albums'&&albumCoverHints)query.limit=Math.min(query.limit,ALBUM_COVER_LIMIT);
      const rows = await media.musicPage(resource, query);
      let items = rows.slice(0, query.limit); const last = items.at(-1);
      const nextCursor = rows.length > query.limit && last ? Buffer.from(JSON.stringify({ v: 1, identity: identity(resource, query), title: Array.from('name' in last ? last.name : last.title).slice(0, 256).join(''), id: last.id })).toString('base64url') : null;
      if(resource==='tracks'&&coverHints){
        const missing=items.flatMap(item=>'artworkReference' in item&&!item.artworkReference?[item.id]:[]);
        const hints=missing.length?await coverHints(missing).catch(()=>null):null;
        if(hints?.size)return {items:items.map(item=>{
          const hint='artworkReference' in item&&!item.artworkReference?hints.get(item.id):undefined;
          return hint?{...item,artworkReference:hint}:item;
        }),nextCursor};
      }
      if(resource==='albums'&&collections&&items.length){
        const grouped=await collections.cards(items.map(item=>item.id)).catch(()=>null);
        if(grouped?.size)items=[...new Map(items.map(item=>{
          const card=grouped.get(item.id)??item;return [card.id,card];
        })).values()];
      }
      if(resource==='albums'&&albumCoverHints&&items.length){
        const hints=await albumCoverHints(items.map(item=>item.id)).catch(()=>null);
        if(hints?.size)return {items:items.map(item=>{const coverTrackId=hints.get(item.id);return coverTrackId?{...item,coverTrackId}:item;}),nextCursor};
      }
      return { items, nextCursor };
    });
    if (resource !== 'tracks') app.get<{ Params: { id: string } }>(`/api/music/${resource}/:id`, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      await app.authorization.requireMember(request);
      if (!isUuid(request.params.id)) return reply.code(400).send({ error: 'Invalid catalog ID' });
      if (!media) return reply.code(503).send({ error: 'Music unavailable' });
      const item = (await media.musicPage(resource, { limit: 1 }, request.params.id))[0];
      if(item&&resource==='albums'&&collections){
        const collection=await collections.detail(request.params.id.toLowerCase()).catch(()=>null);
        if(collection)return {...item,collection};
      }
      return item ?? reply.code(404).send({ error: 'Catalog entity not found' });
    });
  }
  app.get<{ Querystring: { artistId?: string; albumId?: string; search?: string } }>('/api/music/library', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    await app.authorization.requireMember(request);
    const { artistId, albumId, search } = request.query;
    if (Object.keys(request.query).some(key => !['artistId', 'albumId', 'search'].includes(key))
      || (artistId !== undefined && !isUuid(artistId))
      || (albumId !== undefined && !isUuid(albumId))
      || (search !== undefined && (typeof search !== 'string' || search.length > 200 || search.includes('\u0000')))) {
      return reply.code(400).send({ error: 'Invalid library filters' });
    }
    if (!media) return reply.code(503).send({ error: 'Music unavailable' });
    return media.browseMusic({ artistId, albumId, search });
  });
}

function identity(resource: MusicResource, query: MusicPageQuery): string {
  return createHash('sha256').update(JSON.stringify([resource, 'display-prefix256-C-uuid-asc', query.artistId ?? null, query.albumId ?? null, query.search ?? null])).digest('hex');
}
function parsePage(resource: MusicResource, input: Record<string, unknown>): MusicPageQuery {
  const allowed = ['limit', 'cursor', 'search', ...(resource !== 'artists' ? ['artistId'] : []), ...(resource === 'tracks' ? ['albumId'] : [])];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown filter');
  const query: MusicPageQuery = { limit: 50 };
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'string' || !/^\d+$/.test(input.limit)) throw new Error('Invalid limit');
    query.limit = Number(input.limit);
    if (query.limit < 1 || query.limit > 100) throw new Error('Invalid limit');
  }
  for (const key of ['artistId', 'albumId'] as const) if (input[key] !== undefined) {
    if (typeof input[key] !== 'string' || !isUuid(input[key])) throw new Error('Invalid ID');
    query[key] = input[key].toLowerCase();
  }
  if (input.search !== undefined) {
    if (typeof input.search !== 'string' || input.search.length > 200 || input.search.includes('\u0000')) throw new Error('Invalid search');
    // Preserve literal substring matching, including whitespace and case semantics.
    if (input.search !== '') query.search = input.search;
  }
  if (input.cursor !== undefined) {
    if (typeof input.cursor !== 'string' || input.cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(input.cursor)) throw new Error('Invalid cursor');
    const cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
    if (!cursor || cursor.v !== 1 || cursor.identity !== identity(resource, query) || typeof cursor.title !== 'string' || cursor.title.includes('\u0000') || Array.from(cursor.title).length > 256 || typeof cursor.id !== 'string' || !isUuid(cursor.id)) throw new Error('Cursor mismatch');
    query.after = { title: cursor.title, id: cursor.id };
  }
  return query;
}
