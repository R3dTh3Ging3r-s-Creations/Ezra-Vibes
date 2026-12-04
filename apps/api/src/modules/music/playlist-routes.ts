import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Playlists, MusicError, isUuid } from './playlists.js';
import type { PlaylistRepository } from './playlist-repository.js';
import {requireExpectedMusicProfile} from './profile-fence.js';

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 || !(key in value)) {
    throw new MusicError(400, 'Invalid playlist input');
  }
  return (value as Record<string, unknown>)[key];
}
function playlistName(value: unknown): string {
  const name = field(value, 'name');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 200) throw new MusicError(400, 'Expected a playlist name');
  return name.trim();
}
function playlistId(id: string): string {
  if (!isUuid(id)) throw new MusicError(404, 'Playlist not found');
  return id;
}
type PlaylistParams = { Params: { id: string } };

export function registerPlaylistRoutes(app: FastifyInstance, repository?: PlaylistRepository, requireProfile=false) {
  app.register(async routes => {
    const services = new WeakMap<FastifyRequest, Playlists>();
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const member = await app.authorization.requireMember(request);
      if(requireProfile&&!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
      if (Object.keys(request.query as object).length) throw new MusicError(400, 'Invalid playlist input');
      if (!repository) throw new MusicError(503, 'Music unavailable');
      services.set(request, new Playlists(repository, member.profileId));
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof MusicError) return reply.code(error.statusCode).send({ error: error.message });
      throw error; // Parent handler hides database errors and handles Members denial.
    });
    const service = (request: FastifyRequest) => services.get(request)!;
    routes.get('/api/music/playlists', async request => service(request).list());
    routes.post('/api/music/playlists', async (request, reply) => {
      return reply.code(201).send(await service(request).create(playlistName(request.body)));
    });
    routes.get<PlaylistParams>('/api/music/playlists/:id', async request => service(request).get(playlistId(request.params.id)));
    routes.patch<PlaylistParams>('/api/music/playlists/:id', async request => {
      return service(request).rename(playlistId(request.params.id), playlistName(request.body));
    });
    routes.delete<PlaylistParams>('/api/music/playlists/:id', async request => service(request).delete(playlistId(request.params.id)));
    routes.post<PlaylistParams>('/api/music/playlists/:id/items', async request => {
      const id = playlistId(request.params.id), mediaItemId = field(request.body, 'mediaItemId');
      if (!isUuid(mediaItemId)) throw new MusicError(400, 'Expected track ID');
      return service(request).add(id, mediaItemId);
    });
    routes.delete<{ Params: { id: string; itemId: string } }>('/api/music/playlists/:id/items/:itemId', async request => {
      const id = playlistId(request.params.id), { itemId } = request.params;
      if (!isUuid(itemId)) throw new MusicError(404, 'Playlist item not found');
      return service(request).remove(id, itemId);
    });
    routes.put<PlaylistParams>('/api/music/playlists/:id/items/order', async request => {
      const id = playlistId(request.params.id), body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          !Object.hasOwn(body, 'itemIds') || Object.keys(body).some(key => key !== 'itemIds' && key !== 'expectedItemIds')) {
        throw new MusicError(400, 'Invalid playlist input');
      }
      const {itemIds, expectedItemIds} = body as Record<string, unknown>;
      const validIds = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 10000 && value.every(isUuid);
      if (!validIds(itemIds) || (expectedItemIds !== undefined && !validIds(expectedItemIds))) {
        throw new MusicError(400, 'Expected playlist item IDs');
      }
      return service(request).reorder(id, itemIds, expectedItemIds);
    });
  });
}
