import { InvalidLegacyConversionCache } from './conversion-cache.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { MediaDeliveryService, parseByteRange } from './media-delivery.js';
import type { MusicArtworkService } from './music-artwork.js';
import {AppGrantDenied} from '../members/member-repository.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function privateHeaders(reply: FastifyReply) {
  reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
}

export function registerMediaRoutes(app: FastifyInstance, service?: MediaDeliveryService, artwork?: MusicArtworkService, managedArtwork?:Pick<MusicArtworkService,'get'>) {
  app.route<{ Params: { id: string }; Querystring: { format?: string } }>({
    method: ['GET', 'HEAD'], url: '/api/media/:id',
    handler: async (request, reply) => {
      privateHeaders(reply);
      const member=await app.authorization.requireMember(request);
      if (!service) return reply.code(503).send({ error: 'Media delivery unavailable' });
      if (!uuidPattern.test(request.params.id)) return reply.code(404).send({ error: 'Media unavailable' });
      const format = request.query.format;
      if (format !== undefined && format !== 'mp3') return reply.code(400).send({ error: 'Unsupported media format' });
      const controller=new AbortController();
      reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort();});
      let opened;
      try { opened = await service.open(request.params.id, format,controller.signal); }
      catch (error) { if(controller.signal.aborted)return reply;
        if (error instanceof InvalidLegacyConversionCache) return reply.header('Cache-Control', 'private, no-store').code(409).send({ error: 'The saved fallback is unreadable. Try playing the original or contact an administrator.', code: 'INVALID_CONVERSION_CACHE' });
        return reply.code(503).send({ error: 'Media representation unavailable' }); }
      if (!opened) {if(controller.signal.aborted)return reply;return reply.code(404).send({ error: 'Media unavailable' });}
      const release = async () => { if(opened.release)await opened.release();else await opened.handle.close(); };
      if(controller.signal.aborted){await release().catch(()=>{});return reply;}
      if(opened.verifiedPreparation){
        try{const current=await app.authorization.requireMember(request);if(current.profileId.toLowerCase()!==member.profileId.toLowerCase())throw new AppGrantDenied();}
        catch(error){await release().catch(()=>{});throw error;}
        if(controller.signal.aborted){await release().catch(()=>{});return reply;}
      }
      const ifRange=request.headers['if-range'];
      const range = parseByteRange(opened.verifiedConversion&&ifRange!==undefined&&ifRange!==opened.etag?undefined:request.headers.range, opened.size);
      reply.header('Accept-Ranges', 'bytes').header('Content-Type', opened.mimeType).header('ETag', opened.etag).header('Content-Disposition', 'inline');
      if (range === 'unsatisfiable') {
        await release();
        reply.type('application/json; charset=utf-8').header('Content-Range', `bytes */${opened.size}`);
        return reply.code(416).send({ error: 'Requested range is unavailable' });
      }
      const start = range?.start ?? 0;
      const end = range?.end ?? opened.size - 1;
      const length = end - start + 1;
      reply.header('Content-Length', String(length));
      if (range) reply.header('Content-Range', `bytes ${start}-${end}/${opened.size}`).code(206);
      if (request.method === 'HEAD') { await release(); return reply.send(); }
      try {
        const stream=opened.handle.createReadStream({ start, end, autoClose: true });
        if(opened.release)stream.once('close',()=>{void opened.release!().catch(()=>{});});
        return reply.send(stream);
      } catch (error) { await release().catch(()=>{});throw error; }
    },
  });

  app.get<{ Params: { id: string } }>('/api/media/:id/artwork', async (request, reply) => {
    privateHeaders(reply);
    const member=await app.authorization.requireMember(request);
    if (!uuidPattern.test(request.params.id) || (!artwork&&!managedArtwork)) return reply.code(404).send({ error: 'Artwork unavailable' });
    let image;
    try { image = await artwork?.get(request.params.id); } catch { image = null; }
    if(!image&&managedArtwork){
      try { image=await managedArtwork.get(request.params.id); } catch { image=null; }
      if(image&&(await app.authorization.requireMember(request)).profileId!==member.profileId)throw new AppGrantDenied();
    }
    if (!image) return reply.code(404).send({ error: 'Artwork unavailable' });
    return reply.type(image.mime).send(image.bytes);
  });
}
