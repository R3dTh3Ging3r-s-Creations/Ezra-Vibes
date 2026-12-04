import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { AccountStatusLookup, AppGrant, GrantLookup, VerifiedIdentity } from './member-repository.js';

const MAX_BYTES = 262_144;
const MAX_AGE_MS = 900_000;
const invalid = (): never => { throw new Error('Authorization unavailable'); };
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function exact(value: unknown, fields: string[]) {
  const row = record(value);
  if (Object.keys(row).length !== fields.length || fields.some(field => !Object.hasOwn(row, field))) invalid();
  return row;
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const issuer = (value: unknown): value is string => text(value, 160) && /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(value);
const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export function isMediaOrigin(value: string): boolean {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value && !url.username && !url.password; } catch { return false; }
}
/** Fixed operator-configured regular files only. Bounded reads reject symlinks,
 * hard links, oversized/replaced/mutating files and stale snapshots. Never writes.
 */
async function readSnapshot(file: string): Promise<{ value: unknown; freshUntil: number }> {
  if (!isAbsolute(file)) return invalid();
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_BYTES) return invalid();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = await handle.stat();
    const now = Date.now();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.dev !== before.dev || metadata.ino !== before.ino || metadata.size > MAX_BYTES || metadata.mtimeMs > now + 5_000 || now - metadata.mtimeMs >= MAX_AGE_MS) return invalid();
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset > MAX_BYTES || after.size !== offset || after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs || after.ctimeMs !== metadata.ctimeMs) return invalid();
    return { value: JSON.parse(buffer.subarray(0, offset).toString('utf8')), freshUntil: metadata.mtimeMs + MAX_AGE_MS };
  } finally { await handle.close(); }
}
interface RegistryMember { issuer: string; subject: string; alias: string; enabled: boolean; validAfter: number; grants: string[] }
interface RegistryProject { slug: string; origin: string; audience: string; ready: boolean }
function registry(value: unknown): { members: RegistryMember[]; projects: RegistryProject[] } {
  const root = exact(value, ['schemaVersion', 'revision', 'members', 'projects']);
  if (root.schemaVersion !== 1 || !timestamp(root.revision) || root.revision < 1 || !Array.isArray(root.members) || root.members.length > 1000 || !Array.isArray(root.projects) || root.projects.length > 64) return invalid();
  const slugs = new Set<string>();
  const identities = new Set<string>();
  for (const value of root.projects) {
    const project = exact(value, ['slug', 'name', 'summary', 'origin', 'audience', 'ready', 'art']);
    if (!text(project.slug, 64) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(project.slug) || slugs.has(project.slug) || !text(project.name, 80) || !text(project.summary, 280) || !text(project.origin, 2048) || !isMediaOrigin(project.origin) || typeof project.audience !== 'string' || !/^[a-f0-9]{64}$/.test(project.audience) || typeof project.ready !== 'boolean' || (project.art !== null && !text(project.art, 256))) return invalid();
    slugs.add(project.slug);
  }
  for (const value of root.members) {
    const member = exact(value, ['issuer', 'subject', 'alias', 'enabled', 'validAfter', 'grants']);
    if (!issuer(member.issuer) || !text(member.subject, 256) || !text(member.alias, 64) || typeof member.enabled !== 'boolean' || !timestamp(member.validAfter) || !Array.isArray(member.grants) || member.grants.length > 64 || new Set(member.grants).size !== member.grants.length || member.grants.some(grant => typeof grant !== 'string' || !slugs.has(grant))) return invalid();
    const key = JSON.stringify([member.issuer, member.subject]);
    if (identities.has(key)) return invalid();
    identities.add(key);
  }
  return { members: root.members as RegistryMember[], projects: root.projects as RegistryProject[] };
}
function sessionFence(value: unknown, identity: VerifiedIdentity): number {
  const root = exact(value, ['schemaVersion', 'revision', 'entries']);
  if (root.schemaVersion !== 1 || !timestamp(root.revision) || root.revision < 1 || !Array.isArray(root.entries) || root.entries.length > 1000) return invalid();
  const identities = new Set<string>();
  let fence = 0;
  for (const value of root.entries) {
    const entry = exact(value, ['issuer', 'subject', 'validAfter']);
    if (!issuer(entry.issuer) || !text(entry.subject, 256) || !timestamp(entry.validAfter)) return invalid();
    const key = JSON.stringify([entry.issuer, entry.subject]);
    if (identities.has(key)) return invalid();
    identities.add(key);
    if (entry.issuer === identity.issuer && entry.subject === identity.subject) fence = entry.validAfter;
  }
  return fence;
}
/** Source protocol: registry members bind issuer/subject; grant slugs refer to
 * ready projects; signed iat must meet max(member.validAfter, session fence).
 * Origin/audience are pinned to the configured media application, never token URLs.
 */
export function registryFileGrantLookup(config: { registryFile: string; sessionsFile: string; appId: string; origin: string; audience: string }, observeValidatedSnapshots?:(deadline:number)=>void): GrantLookup {
  return async (identity, appId): Promise<AppGrant | null> => {
    const [registrySnapshot, sessionsSnapshot] = await Promise.all([readSnapshot(config.registryFile), readSnapshot(config.sessionsFile)]);
    const snapshot = registry(registrySnapshot.value);
    const member = snapshot.members.find(value => value.issuer === identity.issuer && value.subject === identity.subject);
    const project = snapshot.projects.find(value => value.slug === config.appId);
    const fence = sessionFence(sessionsSnapshot.value, identity);
    if (appId !== config.appId || !member?.enabled || !member.grants.includes(config.appId) || !project?.ready || project.origin !== config.origin || project.audience !== config.audience || !identity.audience.includes(config.audience) || !Number.isSafeInteger(identity.issuedAt) || identity.issuedAt < Math.max(member.validAfter, fence) * 1000 || identity.expiresAt <= Date.now()) return null;
    const snapshotDeadline=Math.min(registrySnapshot.freshUntil,sessionsSnapshot.freshUntil);
    try{observeValidatedSnapshots?.(snapshotDeadline);}catch{/* Advisory observation must never change admission. */}
    return { issuer: identity.issuer, subject: identity.subject, appId, enabled: true, granted: true, validUntil: Math.min(identity.expiresAt, snapshotDeadline) };
  };
}

/** Informational app-grant status only. It never admits a session or writes Members.
 * Read the same fully validated, fresh registry as admission. Unknown status never
 * substitutes for the signature, grant and session-fence checks above.
 */
export function registryFileAccountStatuses(config: { registryFile: string; appId: string; origin: string; audience: string }): AccountStatusLookup {
  return async identities => {
    try {
      const snapshot = registry((await readSnapshot(config.registryFile)).value);
      const project = snapshot.projects.find(project => project.slug === config.appId);
      if (!project || project.origin !== config.origin || project.audience !== config.audience) return identities.map(() => ({ grantStatus: 'unknown' }));
      return identities.map(identity => {
        const member = snapshot.members.find(member => member.issuer === identity.issuer && member.subject === identity.subject);
        // Withhold aliases resembling email addresses; identities and email never
        // become an account-list fallback or reach browser responses.
        const alias = member && !member.alias.includes('@') ? member.alias : undefined;
        return { grantStatus: project.ready && member?.enabled && member.grants.includes(config.appId) ? 'granted' : 'revoked', ...(alias ? { alias } : {}) };
      });
    } catch { return identities.map(() => ({ grantStatus: 'unknown' })); }
  };
}
