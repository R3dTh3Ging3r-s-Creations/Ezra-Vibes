import type { Pool } from 'pg';
import { isAbsolute } from 'node:path';
import { MemberRepository, PostgresProfileStore } from '../modules/members/member-repository.js';
import { isMediaOrigin, registryFileGrantLookup, registryFileAccountStatuses } from '../modules/members/registry-file-grants.js';
import { createIdentityVerifier, fileJwksSource } from './authentication.js';
import type { AuthenticationOptions } from './authorization.js';

/** Both shipped entrypoints compose the read-only registry and session-fence
 * adapter here. Missing configuration leaves admission closed.
 */
export function authenticationFromEnvironment(database: Pool, environment = process.env, observeValidatedSnapshots?:(deadline:number)=>void): AuthenticationOptions | undefined {
  const issuer = environment.MEMBERS_ISSUER;
  const audience = environment.MEMBERS_AUDIENCE;
  const keyFile = environment.MEMBERS_PUBLIC_JWKS_FILE;
  const appId = environment.MEMBERS_MEDIA_APP_ID;
  const origin = environment.MEMBERS_MEDIA_ORIGIN;
  const registryFile = environment.MEMBERS_REGISTRY_FILE;
  const sessionsFile = environment.MEMBERS_SESSION_REVOCATIONS_FILE;
  if (!issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) || !audience || !/^[a-f0-9]{64}$/.test(audience) || !keyFile || !isAbsolute(keyFile) || !appId || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(appId) || appId.length > 64 || !origin || !isMediaOrigin(origin) || !registryFile || !isAbsolute(registryFile) || !sessionsFile || !isAbsolute(sessionsFile)) return undefined;
  return {
    identityVerifier: createIdentityVerifier({ issuer, audience, keys: fileJwksSource(keyFile) }),
    repository: new MemberRepository({ store: new PostgresProfileStore(database), appId, lookupGrant: registryFileGrantLookup({ registryFile, sessionsFile, appId, origin, audience },observeValidatedSnapshots) }),
    accountStatuses: registryFileAccountStatuses({ registryFile, appId, origin, audience }),
  };
}
