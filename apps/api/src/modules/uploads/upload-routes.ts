import type { FastifyInstance } from 'fastify';
import type { Readable } from 'node:stream';
import { UploadReviewError, UploadReviewService } from './review-service.js';
import { UploadRequestError, UploadService } from './upload-service.js';
import { requireExpectedMusicProfile } from '../music/profile-fence.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function privateHeaders(reply: { header(name: string, value: string): unknown }) {
  reply.header('Cache-Control', 'private, no-store');
}

export function registerUploadRoutes(app: FastifyInstance, uploads?: UploadService, review?: UploadReviewService, requireProfile = false) {
  if (!app.hasContentTypeParser('application/octet-stream')) {
    // Keep the request as a stream. UploadService enforces the byte ceiling
    // while writing to a generated quarantine filename.
    app.addContentTypeParser('application/octet-stream', (request, payload, done) => done(null, payload));
  }
  app.post('/api/uploads', async (request, reply) => {
    privateHeaders(reply);
    const member = await app.authorization.requireMember(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,member.profileId)) return reply;
    if (!uploads) return reply.code(503).send({ error: 'Uploads are not configured' });
    const filename = request.headers['x-original-filename'];
    const confirmed = request.headers['x-original-backup-confirmed'];
    if (typeof filename !== 'string' || typeof confirmed !== 'string') return reply.code(400).send({ error: 'Expected audio filename and backup confirmation' });
    try {
      const result = await uploads.accept({ ownerProfileId: member.profileId, filename, backupConfirmed: confirmed === 'true', body: request.body as Readable });
      return reply.code(202).send(result);
    } catch (error) {
      if (error instanceof UploadRequestError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(500).send({ error: 'Upload unavailable' });
    }
  });

  app.get('/api/admin/uploads', async (request, reply) => {
    privateHeaders(reply);
    const admin = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,admin.profileId)) return reply;
    if (!review) return reply.code(503).send({ error: 'Upload review is not configured' });
    try {
      const records = await review.listQueue();
      return records.map(record => ({
        uploadId: record.id, submittedByProfileId: record.ownerProfileId, filename: record.originalFilename,
        extension: record.extension, sizeBytes: record.sizeBytes, title: record.title, state: record.state,
        validationError: record.validationError, createdAt: record.createdAt ?? null, publishedAt: record.publishedAt ?? null,
      }));
    } catch { return reply.code(500).send({ error: 'Upload queue unavailable' }); }
  });

  app.post<{ Params: { id: string } }>('/api/admin/uploads/:id/approve', async (request, reply) => {
    privateHeaders(reply);
    const admin = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,admin.profileId)) return reply;
    if (!review) return reply.code(503).send({ error: 'Upload review is not configured' });
    if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'Upload unavailable' });
    try { return await review.approve(request.params.id, admin.profileId); }
    catch (error) {
      if (error instanceof UploadReviewError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(500).send({ error: 'Upload approval unavailable' });
    }
  });

  app.post<{ Params: { id: string } }>('/api/admin/uploads/:id/reject', async (request, reply) => {
    privateHeaders(reply);
    const admin = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,admin.profileId)) return reply;
    if (!review) return reply.code(503).send({ error: 'Upload review is not configured' });
    if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'Upload unavailable' });
    try { return await review.reject(request.params.id, admin.profileId); }
    catch (error) {
      if (error instanceof UploadReviewError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(500).send({ error: 'Upload review unavailable' });
    }
  });
}
