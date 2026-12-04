import type { FastifyInstance, FastifyRequest } from 'fastify';
import { MusicError, isUuid } from './playlists.js';
import { NoStationTracksError, StationUpgradeRequiredError,normalizeSeed, type StationService } from './stations.js';
import {requireExpectedMusicProfile} from './profile-fence.js';

function fields(body: unknown, keys: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== keys.length || !keys.every(key => key in body)) throw new MusicError(400, 'Invalid station input');
  return body as Record<string, unknown>;
}
type Params = { Params: { id: string } };
export function registerStationRoutes(app: FastifyInstance, stations?: StationService, requireProfile=false) {
  app.register(async routes => {
    const owners = new WeakMap<FastifyRequest, string>();
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const member = await app.authorization.requireMember(request);
      if((requireProfile||request.headers['x-ezra-station-contract']==='4')&&!requireExpectedMusicProfile(request,reply,member.profileId))return reply;
      const queryKeys=Object.keys(request.query as object);
      if (queryKeys.length && !(request.routeOptions.url === '/api/music/stations/:id/downvotes' && queryKeys.every(key=>key==='after')) && !(request.routeOptions.url === '/api/music/stations/:id/queue' && queryKeys.every(key=>key==='before'||key==='after'))) throw new MusicError(400, 'Invalid station input');
      if (!stations) throw new MusicError(503, 'Music unavailable');
      owners.set(request, member.profileId);
      const params=request.params as {id?:unknown};
      if(request.headers['x-ezra-station-contract']!=='4'&&typeof params.id==='string'&&isUuid(params.id))await stations.requireLegacyClientCompatibility(member.profileId,params.id);
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof NoStationTracksError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      if (error instanceof MusicError) return reply.code(error.statusCode).send({error:error.message,...('code' in error&&typeof error.code==='string'?{code:error.code}:{})});
      throw error;
    });
    const owner = (request: FastifyRequest) => owners.get(request)!;
    const id = (value: string) => { if (!isUuid(value)) throw new MusicError(404, 'Station not found'); return value; };
    const supportsBounded = (request: FastifyRequest) => ['3','4'].includes(String(request.headers['x-ezra-station-contract']));
    const supportsExhausted = (request: FastifyRequest) => request.headers['x-ezra-station-contract'] === '2' || supportsBounded(request);
    const compatibleSession = <T extends { current: unknown } | null>(request: FastifyRequest, session: T): T => {
      if(session&&'seed' in session&&session.seed&&typeof session.seed==='object'&&'kind' in session.seed&&session.seed.kind==='filter'&&request.headers['x-ezra-station-contract']!=='4')throw new StationUpgradeRequiredError();
      if (session && !session.current && !supportsExhausted(request)) throw new MusicError(409, 'Ezra Audio was updated. Refresh this page, then try again.');
      return session;
    };
    routes.post('/api/music/stations', async (request, reply) => {
      const expected=request.headers['x-expected-profile-id'];
      if(typeof expected!=='string')return reply.code(409).send({error:'Ezra Audio was updated. Refresh this page, then try again.',code:'UPGRADE_REQUIRED'});
      if(expected.toLowerCase()!==owner(request).toLowerCase())return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
      const { seed } = normalizeSeed(fields(request.body, ['seed']).seed);
      if(seed.kind==='filter'&&request.headers['x-ezra-station-contract']!=='4')return reply.code(409).send({error:'Refresh Ezra Audio to use rule stations.',code:'UPGRADE_REQUIRED'});
      return reply.code(201).send(await stations!.start(owner(request), seed, supportsExhausted(request), supportsBounded(request)));
    });
    routes.get('/api/music/stations/current', async (request, reply) => reply.send(compatibleSession(request, await stations!.current(owner(request), supportsBounded(request)))));
    routes.get<Params>('/api/music/stations/:id', async request => compatibleSession(request, await stations!.get(owner(request), id(request.params.id), supportsBounded(request))));
    routes.get<{Params:{id:string};Querystring:{before?:unknown;after?:unknown}}>('/api/music/stations/:id/queue', async request => {
      const { before, after } = request.query;
      const parse = (value: unknown): number | undefined => {
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new MusicError(400, 'Invalid station input');
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number > 2147483647) throw new MusicError(400, 'Invalid station input');
        return number;
      };
      if (before !== undefined && after !== undefined) throw new MusicError(400, 'Invalid station input');
      return stations!.queuePage(owner(request), id(request.params.id), { before: parse(before), after: parse(after) });
    });
    routes.post<Params>('/api/music/stations/:id/advance', async request => {
      const { expectedPosition } = fields(request.body, ['expectedPosition']);
      if (typeof expectedPosition !== 'number' || !Number.isSafeInteger(expectedPosition) || expectedPosition < 0) throw new MusicError(400, 'Expected station position');
      return stations!.advance(owner(request), id(request.params.id), expectedPosition);
    });
    routes.post<Params>('/api/music/stations/:id/feedback', async request => {
      const body = request.body;
      if (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 2 && 'trackId' in body && 'vote' in body) {
        throw new MusicError(409, 'Ezra Audio was updated. Refresh this page, then try again.');
      }
      const { trackId, vote, expectedPosition } = fields(request.body, ['trackId', 'vote', 'expectedPosition']);
      if (!isUuid(trackId) || (vote !== 'up' && vote !== 'down') || typeof expectedPosition !== 'number' || !Number.isSafeInteger(expectedPosition) || expectedPosition < 0) throw new MusicError(400, 'Expected track ID, station position and thumbs vote');
      return stations!.feedback(owner(request), id(request.params.id), trackId, vote, expectedPosition);
    });
    routes.post<Params>('/api/music/stations/:id/previous', async request => {
      const { expectedPosition } = fields(request.body, ['expectedPosition']);
      if (typeof expectedPosition !== 'number' || !Number.isSafeInteger(expectedPosition) || expectedPosition < 0) throw new MusicError(400, 'Expected station position');
      return stations!.previous(owner(request), id(request.params.id), expectedPosition, supportsBounded(request));
    });
    routes.get<{Params:{id:string};Querystring:{after?:string}}>('/api/music/stations/:id/downvotes',async request=>{
      const after=request.query.after;
      if(after!==undefined&&!isUuid(after))throw new MusicError(400,'Invalid station input');
      return stations!.downvotes(owner(request),id(request.params.id),after?.toLowerCase());
    });
    routes.post<Params>('/api/music/stations/:id/downvotes/remove',async request=>{
      const {trackId}=fields(request.body,['trackId']);
      if(!isUuid(trackId))throw new MusicError(400,'Expected track ID');
      return stations!.removeDownvote(owner(request),id(request.params.id),trackId.toLowerCase());
    });
    routes.post<Params>('/api/music/stations/:id/position', async request => {
      const body=request.body;
      if(body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===1&&'position' in body)throw new MusicError(409,'Ezra Audio was updated. Refresh this page, then try again.');
      const { position,expectedPosition } = fields(body, ['position','expectedPosition']);
      if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0 || position>2147483647 || typeof expectedPosition!=='number' || !Number.isSafeInteger(expectedPosition) || expectedPosition<0 || expectedPosition>2147483647) throw new MusicError(400, 'Expected station queue positions');
      return stations!.setPosition(owner(request), id(request.params.id), position, expectedPosition,supportsBounded(request));
    });
    routes.post<Params>('/api/music/stations/:id/save', async (request, reply) => {
      const { name } = fields(request.body, ['name']);
      if (typeof name !== 'string') throw new MusicError(400, 'Expected a playlist name');
      if (request.headers.prefer === 'return=minimal') {
        const receipt = await stations!.saveMix(owner(request), id(request.params.id), name, true);
        return reply.code(201).header('Preference-Applied', 'return=minimal').send(receipt);
      }
      return reply.code(201).send(await stations!.saveMix(owner(request), id(request.params.id), name));
    });
  });
}
