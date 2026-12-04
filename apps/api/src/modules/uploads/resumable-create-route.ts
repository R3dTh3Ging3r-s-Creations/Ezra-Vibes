import type {FastifyInstance, FastifyRequest} from 'fastify';
import {requireExpectedMusicProfile} from '../music/profile-fence.js';
import {ResumableUploadError,type ResumableSessionStore} from './resumable-session-store.js';

const fields = ['backupConfirmed','contentHash','filename','kind','requestId','sizeBytes'];
export const resumableChunkSize = 4 * 1024 * 1024;
export const resumableTtlSeconds = 24 * 60 * 60;

export function registerResumableUploadCreate(app: FastifyInstance, store: Pick<ResumableSessionStore,'create'>) {
  const profiles = new WeakMap<FastifyRequest,string>();
  app.post('/api/uploads/resumable', {
    bodyLimit: 4096,
    async onRequest(request, reply) {
      reply.header('Cache-Control','private, no-store');
      const member = await app.authorization.requireMember(request);
      if (!requireExpectedMusicProfile(request,reply,member.profileId)) return reply;
      profiles.set(request,member.profileId);
    },
  }, async (request,reply) => {
    const ownerId = profiles.get(request);
    if (!ownerId) return reply.code(503).send({error:'Upload unavailable'});
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== fields.join(',')) return reply.code(400).send({error:'Invalid upload request'});
    const {kind,filename,sizeBytes,contentHash,backupConfirmed,requestId} = body as Record<string,unknown>;
    if ((kind!=='track'&&kind!=='audiobook') || typeof filename!=='string' || typeof sizeBytes!=='number'
      || typeof contentHash!=='string' || backupConfirmed!==true || typeof requestId!=='string') {
      return reply.code(400).send({error:'Invalid upload request'});
    }
    try {
      const {id,status,chunkCount,receivedBytes,receivedChunks,expiresAt} = await store.create({
        ownerId,kind,filename,sizeBytes,contentHash,backupConfirmed,requestId,chunkSize:resumableChunkSize,ttlSeconds:resumableTtlSeconds,
      });
      return reply.code(201).send({id,status,chunkSize:resumableChunkSize,chunkCount,receivedBytes,receivedChunks,expiresAt});
    } catch(error) {
      if (error instanceof ResumableUploadError) {
        if (error.code==='invalid') return reply.code(400).send({error:'Invalid upload request'});
        if (error.code==='capacity') return reply.code(429).send({error:'Upload capacity reached'});
        if (error.code==='conflict') return reply.code(409).send({error:'Upload request changed or expired'});
      }
      return reply.code(503).send({error:'Upload unavailable'});
    }
  });
}
