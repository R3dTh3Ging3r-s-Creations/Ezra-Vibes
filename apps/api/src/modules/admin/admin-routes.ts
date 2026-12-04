import { randomUUID } from 'node:crypto';
import type {ReadMembersSnapshotStatus} from './members-snapshot-observation.js';
import type {LibraryConditions} from './library-conditions.js';
import {chapterWorkerSocketProbe,createOperatorStatus} from './operator-status.js';
import { requireExpectedMusicProfile } from '../music/profile-fence.js';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { AppGrantDenied, bounded, type AccountStatusLookup } from '../members/member-repository.js';

type Role = 'member' | 'admin';
class AdminRequestError extends Error {
  constructor(readonly statusCode: 404 | 409, message: string) { super(message); }
}

/** Administrative data only. No joins to personal state or source file tables. */
export class AdminAccounts {
  readonly operatorStatus:ReturnType<typeof createOperatorStatus>;
  constructor(private readonly database: Pool, private readonly statuses?: AccountStatusLookup, chapterSocketPath?:string, library?:LibraryConditions, membersSnapshot?:ReadMembersSnapshotStatus) {
    this.operatorStatus=createOperatorStatus(()=>this.database.query('SELECT 1'),undefined,undefined,chapterWorkerSocketProbe(chapterSocketPath),library,membersSnapshot);
  }
  async list() {
    const { rows } = await this.database.query<{ id: string; issuer: string; subject: string; role: Role }>('SELECT id,issuer,subject,role FROM profiles ORDER BY created_at,id');
    const statuses = await bounded(() => this.statuses ? this.statuses(rows) : Promise.resolve(rows.map(() => ({ grantStatus: 'unknown' as const }))), 2_000)
      .catch(() => rows.map(() => ({ grantStatus: 'unknown' as const })));
    return rows.map((row,index) => {
      const status = statuses[index];
      return { profileId: row.id, displayName: status && 'alias' in status && status.alias ? status.alias : `Profile ${row.id}`, role: row.role, grantStatus: status?.grantStatus ?? 'unknown' };
    });
  }
  async change(actor: string, target: string, role: Role | null) {
    const client = await this.database.connect();
    try {
      await client.query('BEGIN');
      // Shared with host bootstrap, and always acquired before profile locks.
      // All role changes/deletions serialize here, including from different hosts.
      const lock = await client.query('SELECT singleton FROM bootstrap_state WHERE singleton=TRUE FOR UPDATE');
      if (lock.rowCount !== 1) throw new Error('Administration unavailable');
      const currentActor = await client.query<{ role: Role }>('SELECT role FROM profiles WHERE id=$1', [actor]);
      // Recheck after serialization: a request authorized before another admin
      // demoted/deleted its actor may no longer mutate accounts.
      if (currentActor.rows[0]?.role !== 'admin') throw new AppGrantDenied();
      const { rows } = await client.query<{ role: Role }>('SELECT role FROM profiles WHERE id=$1 FOR UPDATE', [target]);
      const previous = rows[0];
      if (!previous) throw new AdminRequestError(404, 'Profile unavailable');
      if (previous.role === 'admin' && role !== 'admin') {
        const admins = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM profiles WHERE role='admin'");
        if (admins.rows[0]!.count <= 1) throw new AdminRequestError(409, 'The last app administrator must be retained');
      }
      if (role === null) await client.query('DELETE FROM profiles WHERE id=$1', [target]);
      else if (role !== previous.role) await client.query('UPDATE profiles SET role=$1 WHERE id=$2', [role,target]);
      if (role !== previous.role) {
        await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
          VALUES ($1,$2,$3,'profile',$4,$5)`, [randomUUID(),actor,role === null ? 'profile.deleted' : 'profile.role.changed',target, JSON.stringify(role === null ? {} : {from:previous.role,to:role})]);
      }
      await client.query('COMMIT');
      return { profileId: target, ...(role === null ? { deleted: true } : { role }) };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async audit() {
    // Deliberately omit arbitrary JSON details. Older audit producers may contain
    // storage information; allow only the durable administrative envelope here.
    const { rows } = await this.database.query(`SELECT id,actor_profile_id AS "actorProfileId",action,target_type AS "targetType",target_id AS "targetId",created_at AS "createdAt"
      FROM admin_audit_events ORDER BY created_at DESC,id DESC LIMIT 100`);
    return rows;
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const bodyRecord = (body: unknown): body is Record<string, unknown> => !!body && typeof body === 'object' && !Array.isArray(body);
export function registerAdminRoutes(app: FastifyInstance, accounts?: AdminAccounts, requireProfile = false) {
  app.get('/api/admin/operator-status', async(request,reply)=>{
    reply.header('Cache-Control','private, no-store');
    const actor=await app.authorization.requireAdmin(request);
    if(!requireExpectedMusicProfile(request,reply,actor.profileId))return reply;
    if(!accounts)return reply.code(503).send({error:'Service status is unavailable.'});
    return accounts.operatorStatus();
  });
  app.get('/api/admin/accounts', async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    const actor = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,actor.profileId)) return reply;
    if (!accounts) return reply.code(503).send({error:'Account administration is not configured'});
    return accounts.list();
  });
  app.get('/api/admin/audit', async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    const actor = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,actor.profileId)) return reply;
    if (!accounts) return reply.code(503).send({error:'Account administration is not configured'});
    return accounts.audit();
  });
  app.patch<{Params:{id:string}}>('/api/admin/accounts/:id/role', async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    const actor = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,actor.profileId)) return reply;
    if (!accounts) return reply.code(503).send({error:'Account administration is not configured'});
    if (!uuid.test(request.params.id)) return reply.code(404).send({error:'Profile unavailable'});
    if (!bodyRecord(request.body) || Object.keys(request.body).length !== 1 || (request.body.role !== 'admin' && request.body.role !== 'member')) return reply.code(400).send({error:'Expected app role member or admin only'});
    try { return await accounts.change(actor.profileId,request.params.id,request.body.role); }
    catch (error) { if (error instanceof AdminRequestError) return reply.code(error.statusCode).send({error:error.message}); throw error; }
  });
  app.delete<{Params:{id:string}}>('/api/admin/accounts/:id', async (request,reply) => {
    reply.header('Cache-Control','private, no-store');
    const actor = await app.authorization.requireAdmin(request);
    if (requireProfile && !requireExpectedMusicProfile(request,reply,actor.profileId)) return reply;
    if (!accounts) return reply.code(503).send({error:'Account administration is not configured'});
    if (!uuid.test(request.params.id)) return reply.code(404).send({error:'Profile unavailable'});
    if (!bodyRecord(request.body) || Object.keys(request.body).length !== 1 || request.body.confirmationProfileId !== request.params.id) return reply.code(400).send({error:'Confirm the exact profile ID to delete'});
    try { return await accounts.change(actor.profileId,request.params.id,null); }
    catch (error) { if (error instanceof AdminRequestError) return reply.code(error.statusCode).send({error:error.message}); throw error; }
  });
}
