import { createPublicKey, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { bounded, type VerifiedIdentity } from '../modules/members/member-repository.js';

export type IdentityRequest = { headers: Record<string, string | string[] | undefined> };
export class AuthError extends Error {
  readonly statusCode = 401;
  constructor() { super('Authentication required'); }
}
export interface IdentityVerifier { verify(request: IdentityRequest): Promise<VerifiedIdentity | AuthError> }
export type SigningKey = JsonWebKey & { kid?: string; alg?: string; use?: string };
export interface JwksSnapshot { keys: SigningKey[]; refreshedAt: number }
export interface JwksSource { get(): Promise<JwksSnapshot> }
/** Fixed-source loader, coalesced and rate-limited. Failed refreshes invalidate the
 * snapshot. The source freshness comes from the trusted refresh job, not a read.
 */
export function createJwksSource({ load, timeoutMs = 2_000, refreshMs = 300_000 }: { load: () => Promise<JwksSnapshot>; timeoutMs?: number; refreshMs?: number }): JwksSource {
  let cached: JwksSnapshot | undefined;
  let nextRead = 0;
  let pending: Promise<JwksSnapshot> | undefined;
  return { async get() {
    const now = Date.now();
    if (pending) return pending;
    if (now < nextRead) {
      if (!cached) throw new Error('Keys unavailable');
      return cached;
    }
    nextRead = now + Math.max(30_000, refreshMs);
    pending = bounded(load, timeoutMs).then(value => { cached = value; return value; }).catch(() => { cached = undefined; throw new Error('Keys unavailable'); }).finally(() => { pending = undefined; });
    return pending;
  } };
}
/** Read only a deployment-supplied public JWKS file. The existing trusted host
 * refresh job owns fetching and atomic replacement; no URL is derived from JWTs.
 */
export function fileJwksSource(path: string): JwksSource {
  return createJwksSource({ load: async () => {
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size > 128_000) throw new Error('Invalid key source');
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || !('keys' in value) || !Array.isArray(value.keys)) throw new Error('Invalid key source');
    return { keys: value.keys, refreshedAt: metadata.mtimeMs };
  } });
}
function parsePart(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('Malformed token');
  const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed token');
  return value as Record<string, unknown>;
}
export function createIdentityVerifier(config: { issuer: string; audience: string; keys: JwksSource }): IdentityVerifier {
  return { async verify(request) {
    try {
      if (!config.issuer || !config.audience) return new AuthError();
      const token = request.headers['cf-access-jwt-assertion'];
      if (typeof token !== 'string' || token.length > 16_384) return new AuthError();
      const parts = token.split('.');
      if (parts.length !== 3 || !parts.every(Boolean)) return new AuthError();
      const [headerPart, bodyPart, signaturePart] = parts as [string, string, string];
      const header = parsePart(headerPart);
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit !== undefined || header.jku !== undefined || header.x5u !== undefined) return new AuthError();
      const snapshot = await config.keys.get();
      const now = Date.now();
      if (!Number.isFinite(snapshot.refreshedAt) || snapshot.refreshedAt > now + 30_000 || now - snapshot.refreshedAt > 900_000 || !Array.isArray(snapshot.keys) || snapshot.keys.length > 32) return new AuthError();
      const keys = snapshot.keys.filter(key => key.kid === header.kid);
      if (keys.length !== 1) return new AuthError();
      const key = keys[0]!;
      if (key.kty !== 'RSA' || (key.alg !== undefined && key.alg !== 'RS256') || (key.use !== undefined && key.use !== 'sig') || key.d !== undefined) return new AuthError();
      if (!/^[A-Za-z0-9_-]+$/.test(signaturePart) || !verifySignature('RSA-SHA256', Buffer.from(`${headerPart}.${bodyPart}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signaturePart, 'base64url'))) return new AuthError();
      const claims = parsePart(bodyPart);
      const audience = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
      if (typeof claims.iat !== 'number' || !Number.isSafeInteger(claims.iat) || claims.iat < 0 || claims.iat * 1000 > now + 5_000 || typeof claims.exp !== 'number' || claims.exp <= claims.iat || typeof claims.sub !== 'string' || claims.sub.length > 256) return new AuthError();
      if (claims.iss !== config.issuer || typeof claims.sub !== 'string' || !claims.sub || !Array.isArray(audience) || !audience.every(value => typeof value === 'string') || !audience.includes(config.audience) || typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= now || (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || !Number.isSafeInteger(claims.nbf) || claims.nbf * 1000 > now))) return new AuthError();
      return { issuer: config.issuer, subject: claims.sub, audience, issuedAt: claims.iat * 1000, expiresAt: claims.exp * 1000, claims: Object.freeze(claims) };
    } catch { return new AuthError(); }
  } };
}
export const unavailableIdentityVerifier: IdentityVerifier = { async verify() { return new AuthError(); } };
