import { AppGrantDenied } from '../modules/members/member-repository.js';
import { AuthError, type IdentityRequest } from './authentication.js';
import type { AuthenticationOptions } from './authorization.js';
import type { Pool } from 'pg';
import { authenticationFromEnvironment } from './authentication-config.js';

export async function bootstrapFirstAdminFromEnvironment(database: Pool, request: IdentityRequest, environment = process.env): Promise<boolean> {
  const authentication = authenticationFromEnvironment(database, environment);
  const issuer = environment.MEMBERS_BOOTSTRAP_OWNER_ISSUER;
  const subject = environment.MEMBERS_BOOTSTRAP_OWNER_SUBJECT;
  if (!authentication || !issuer || !subject) throw new AuthError();
  return bootstrapFirstAdmin({ ...authentication, owner: { issuer, subject }, request });
}

/** Host-side only. Never register this procedure as an HTTP route. The caller
 * supplies the operator-configured exact owner and a fresh signed Access token
 * using protected stdin, never command-line arguments or HTTP promotion paths.
 */
export async function bootstrapFirstAdmin(options: AuthenticationOptions & { owner: { issuer: string; subject: string }; request: IdentityRequest }): Promise<boolean> {
  const identity = await options.identityVerifier.verify(options.request);
  if (identity instanceof AuthError) throw identity;
  if (!options.owner.issuer || !options.owner.subject || identity.issuer !== options.owner.issuer || identity.subject !== options.owner.subject) throw new AppGrantDenied();
  const member = await options.repository.resolveOrCreateProfile(identity);
  if (member instanceof AppGrantDenied) throw member;
  return options.repository.bootstrap(identity);
}
