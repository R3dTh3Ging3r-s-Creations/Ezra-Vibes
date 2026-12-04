import type { FastifyInstance, FastifyRequest } from 'fastify';
import { MusicError, isUuid } from './playlists.js';
import { MoodService, MoodTrackNotFoundError, moodKeys, type MoodKey } from './moods.js';
import {requireExpectedMusicProfile} from './profile-fence.js';

type MoodParams = { Params: { trackId: string } };

function correction(body: unknown): MoodKey {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new MusicError(400, 'Invalid mood input');
  const fields = Object.keys(body);
  const moodKey = (body as Record<string, unknown>).moodKey;
  if (fields.length !== 1 || fields[0] !== 'moodKey' || typeof moodKey !== 'string' || !moodKeys.includes(moodKey as MoodKey)) {
    throw new MusicError(400, 'Expected a mood key');
  }
  return moodKey as MoodKey;
}

function trackId(value: string): string {
  if (!isUuid(value)) throw new MoodTrackNotFoundError();
  return value;
}

export function registerMoodRoutes(app: FastifyInstance, moods?: MoodService, requireProfile=false) {
  app.register(async routes => {
    const owners = new WeakMap<FastifyRequest, string>();
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const member = await app.authorization.requireMember(request);
      if(requireProfile&&!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
      if (Object.keys(request.query as object).length) throw new MusicError(400, 'Invalid mood input');
      if (!moods) throw new MusicError(503, 'Music unavailable');
      owners.set(request, member.profileId);
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof MoodTrackNotFoundError) return reply.code(404).send({ error: error.message });
      if (error instanceof MusicError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    });
    const owner = (request: FastifyRequest) => owners.get(request)!;
    const id = (value: string) => trackId(value);
    routes.get<MoodParams>('/api/music/moods/:trackId', async request => moods!.snapshot(owner(request), id(request.params.trackId)));
    routes.put<MoodParams>('/api/music/moods/:trackId', async request => moods!.correct(owner(request), id(request.params.trackId), correction(request.body)));
    routes.delete<MoodParams>('/api/music/moods/:trackId', async request => {
      if (request.body !== undefined) throw new MusicError(400, 'Invalid mood input');
      return moods!.clearCorrection(owner(request), id(request.params.trackId));
    });
  });
}
