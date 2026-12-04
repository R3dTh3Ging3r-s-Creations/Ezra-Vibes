import type {FastifyInstance} from 'fastify';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import type {ResumableSessionStore} from './resumable-session-store.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function registerResumableUploadStatus(app: FastifyInstance, store: Pick<ResumableSessionStore, 'getMemberProgress'>) {
  app.get<{Params:{id:string}}>('/api/uploads/resumable/:id', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    const member = await app.authorization.requireMember(request);
    if (!requireExpectedMusicProfile(request, reply, member.profileId)) return reply;
    if (!uuid.test(request.params.id)) return reply.code(404).send({error:'Upload unavailable'});
    try {
      const progress = await store.getMemberProgress(request.params.id, member.profileId);
      if (!progress) return reply.code(404).send({error:'Upload unavailable'});
      const {id,kind,status,sizeBytes,chunkSize,chunkCount,receivedBytes,receivedChunks,receivedChunkIndexes,expiresAt} = progress;
      return {id,kind,status,sizeBytes,chunkSize,chunkCount,receivedBytes,receivedChunks,receivedChunkIndexes,expiresAt};
    } catch {
      return reply.code(503).send({error:'Upload status unavailable'});
    }
  });
}
