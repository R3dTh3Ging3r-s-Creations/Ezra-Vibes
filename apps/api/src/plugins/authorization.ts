import type { SavedStationsCapability } from '../modules/music/saved-station-runtime.js';
import type { FastifyInstance } from 'fastify';
import { AppGrantDenied, type AccountStatusLookup, type MemberRepository, type AuthenticatedMember } from '../modules/members/member-repository.js';
import { AuthError, type IdentityVerifier, type IdentityRequest } from './authentication.js';

export interface AuthenticationOptions { identityVerifier: IdentityVerifier; repository: MemberRepository; accountStatuses?: AccountStatusLookup }
export class Authorization {
  constructor(private readonly options?: AuthenticationOptions) {}
  async requireMember(request: IdentityRequest): Promise<AuthenticatedMember> {
    if (!this.options) throw new AuthError();
    const identity = await this.options.identityVerifier.verify(request).catch(() => new AuthError());
    if (identity instanceof AuthError) throw identity;
    const member = await this.options.repository.resolveOrCreateProfile(identity);
    if (member instanceof AppGrantDenied) throw member;
    return member;
  }
  async requireAdmin(request: IdentityRequest): Promise<AuthenticatedMember> {
    const member = await this.requireMember(request);
    if (member.role !== 'admin') throw new AppGrantDenied();
    return member;
  }
}
declare module 'fastify' { interface FastifyInstance { authorization: Authorization } }
export function registerAuthentication(app: FastifyInstance, options?: AuthenticationOptions, audiobookFieldEditorVersion?:1,audiobookBookshelfVersion?:1,albumGridCovers?:true,songDetailsMetadataVersion?:1,savedStations?:SavedStationsCapability,musicTitleEditorVersion?:1,administration?:'managed-library-read-only') {
  const authorization = new Authorization(options);
  app.decorate('authorization', authorization);
  app.setErrorHandler((error, _request, reply) => {
    const unavailable = typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 503;
    const status = unavailable ? 503 : error instanceof AuthError ? 401 : error instanceof AppGrantDenied ? 403 : 500;
    const message = status === 401 ? 'Sign in to Vibes.' : status === 403 ? 'Access denied.' : 'Request unavailable.';
    return reply.header('Cache-Control', 'private, no-store').code(status).send({error:message});
  });
  app.get('/api/session', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const member = await authorization.requireMember(request);
    return { profileId: member.profileId, role: member.role,
      ...(administration?{administration}:{}),
      ...(savedStations?{savedStations}:{}),
      ...(member.role==='admin'&&audiobookFieldEditorVersion===1?{audiobookFieldEditorVersion:1}:{}),
      ...(member.role==='admin'&&musicTitleEditorVersion===1?{musicTitleEditorVersion:1}:{}),
      ...(audiobookBookshelfVersion===1?{audiobookBookshelfVersion:1}:{}),
      ...(albumGridCovers===true?{albumGridCovers:true}:{}),
      ...(songDetailsMetadataVersion===1?{songDetailsMetadataVersion:1}:{}) };
  });
}
