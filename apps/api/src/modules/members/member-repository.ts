import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  audience: string[];
  issuedAt: number;
  expiresAt: number;
  claims: Readonly<Record<string, unknown>>;
}
export interface AuthenticatedMember {
  profileId: string;
  issuer: string;
  subject: string;
  role: 'member' | 'admin';
}
export interface AccountGrantStatus { grantStatus: 'granted' | 'revoked' | 'unknown'; alias?: string }
export type AccountStatusLookup = (identities: readonly { issuer: string; subject: string }[]) => Promise<AccountGrantStatus[]>;
export class AppGrantDenied extends Error {
  readonly statusCode = 403;
  constructor() { super('Access denied'); }
}
export interface ProfileStore {
  resolve(identity: VerifiedIdentity): Promise<AuthenticatedMember>;
  bootstrap(identity: VerifiedIdentity): Promise<boolean>;
}
/** Adapter must check current membership, explicit app grant AND session revocation.
 * No Members lookup API is assumed. Missing/malformed/unavailable data denies.
 */
export type GrantLookup = (identity: VerifiedIdentity, appId: string) => Promise<unknown>;
export interface AppGrant {
  issuer: string;
  subject: string;
  appId: string;
  enabled: boolean;
  granted: boolean;
  validUntil: number;
}
export async function bounded<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Unavailable')), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
export class MemberRepository {
  constructor(private readonly options: { store: ProfileStore; appId: string; lookupGrant?: GrantLookup; timeoutMs?: number }) {}
  async hasCurrentGrant(identity: VerifiedIdentity): Promise<boolean> {
    try {
      if (!this.options.appId || !this.options.lookupGrant) return false;
      const grant = await bounded(() => this.options.lookupGrant!(identity, this.options.appId), this.options.timeoutMs ?? 2_000) as Partial<AppGrant> | null;
      return !!grant && grant.issuer === identity.issuer && grant.subject === identity.subject &&
        grant.appId === this.options.appId && grant.enabled === true && grant.granted === true &&
        typeof grant.validUntil === 'number' && Number.isFinite(grant.validUntil) && grant.validUntil > Date.now();
    } catch { return false; }
  }
  async resolveOrCreateProfile(identity: VerifiedIdentity): Promise<AuthenticatedMember | AppGrantDenied> {
    if (!await this.hasCurrentGrant(identity)) return new AppGrantDenied();
    try { return await this.options.store.resolve(identity); } catch { return new AppGrantDenied(); }
  }
  async bootstrap(identity: VerifiedIdentity) { return this.options.store.bootstrap(identity); }
}

/** Sole source of app roles. JWT/provider role claims are deliberately ignored. */
export class PostgresProfileStore implements ProfileStore {
  constructor(private readonly database: Pool) {}
  private async upsert(client: Pick<PoolClient, 'query'>, identity: VerifiedIdentity) {
    const result = await client.query<{ id: string; issuer: string; subject: string; role: 'member' | 'admin' }>(
      `INSERT INTO profiles (id, issuer, subject) VALUES ($1, $2, $3)
       ON CONFLICT (issuer, subject) DO UPDATE SET subject = EXCLUDED.subject
       RETURNING id, issuer, subject, role`, [randomUUID(), identity.issuer, identity.subject]);
    const row = result.rows[0];
    if (!row) throw new Error('Profile unavailable');
    return { profileId: row.id, issuer: row.issuer, subject: row.subject, role: row.role };
  }
  resolve(identity: VerifiedIdentity) { return this.upsert(this.database, identity); }
  async bootstrap(identity: VerifiedIdentity): Promise<boolean> {
    const client = await this.database.connect();
    try {
      await client.query('BEGIN');
      // Lock the durable singleton before reading either condition. Every host-side
      // caller serializes here; completed_at survives deletion of the first admin.
      const state = await client.query<{ completed_at: Date | null }>('SELECT completed_at FROM bootstrap_state WHERE singleton = TRUE FOR UPDATE');
      if (state.rows.length !== 1) throw new Error('Bootstrap unavailable');
      const admins = await client.query('SELECT id FROM profiles WHERE role = $1 LIMIT 1', ['admin']);
      if (state.rows[0]!.completed_at !== null || admins.rows.length > 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const profile = await this.upsert(client, identity);
      await client.query('UPDATE profiles SET role = $1 WHERE id = $2', ['admin', profile.profileId]);
      await client.query('UPDATE bootstrap_state SET completed_at = CURRENT_TIMESTAMP WHERE singleton = TRUE');
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }
}
