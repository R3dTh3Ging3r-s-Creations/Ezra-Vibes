import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { rm } from 'node:fs/promises';
import type { UploadRecord, UploadStore } from './upload-service.js';
import { UploadService } from './upload-service.js';
import { lockLibraryMediaAdmission,type MediaAdmission } from '../library/media-admission.js';
import {assertNoPendingPublication} from './publication-reservations.js';

export class UploadReviewError extends Error {
  constructor(readonly statusCode: 404 | 409, message: string) { super(message); }
}

export class UploadReviewService {
  constructor(private readonly options: { store: UploadStore; uploads: UploadService }) {}
  listQueue(): Promise<UploadRecord[]> { return this.options.store.listReviewQueue(); }
  async approve(id: string, reviewerProfileId: string): Promise<{ uploadId: string; mediaItemId: string }> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new UploadReviewError(404, 'Upload unavailable');
    let record = await this.options.store.get(id);
    if (!record) throw new UploadReviewError(404, 'Upload unavailable');
    try {
      if (record.state === 'pending') {
        if (record.validationError !== null) throw new UploadReviewError(409, 'Upload unavailable');
        await this.options.store.approve(id, reviewerProfileId, this.options.uploads.sourceFor(record));
        record = await this.options.store.get(id);
      }
      if (!record || record.state !== 'approved' || !record.mediaItemId) throw new UploadReviewError(404, 'Upload unavailable');
      await this.options.store.publish(id, upload => this.options.uploads.publish(upload));
    } catch (error) {
      if (error instanceof UploadReviewError) throw error;
      if (error instanceof Error && error.message === 'Upload unavailable') throw new UploadReviewError(404, 'Upload unavailable');
      throw new Error('Upload approval unavailable');
    }
    await rm(await this.options.uploads.quarantinePath(record.quarantineName), { force: true }).catch(() => {});
    return { uploadId: id, mediaItemId: record.mediaItemId };
  }
  async reject(id: string, reviewerProfileId: string): Promise<{ uploadId: string; state: 'rejected' }> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new UploadReviewError(404, 'Upload unavailable');
    try { await this.options.store.reject(id, reviewerProfileId); }
    catch (error) {
      if (error instanceof Error && error.message === 'Upload unavailable') throw new UploadReviewError(404, 'Upload unavailable');
      throw new Error('Upload review unavailable');
    }
    return { uploadId: id, state: 'rejected' };
  }
}

/** Approval metadata commits before a media filename is published. Publication
 * then holds a shared scan-admission lock through the atomic rename and catalog
 * update, so a scan can see either no file or complete, already-approved bytes.
 */
export class PostgresUploadStore implements UploadStore {
  constructor(private readonly database: Pool,private readonly sharedAdmission?:MediaAdmission) {}
  private async write<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
    if(this.sharedAdmission)return this.sharedAdmission.run(work);
    const client=await this.database.connect();
    try{
      await client.query('BEGIN');
      const result=await work(client);
      await client.query('COMMIT');
      return result;
    }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
    finally{client.release();}
  }
  async create(record: UploadRecord): Promise<void> {
    await this.database.query(`INSERT INTO media_uploads
      (id, owner_profile_id, state, quarantine_name, original_filename, extension, size_bytes, content_sha256,
       backup_confirmed_at, title, metadata, validation_error, reviewed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CURRENT_TIMESTAMP,$9,$10,$11,
       CASE WHEN $3 = 'rejected' THEN CURRENT_TIMESTAMP ELSE NULL END)`,
    [record.id, record.ownerProfileId, record.state, record.quarantineName, record.originalFilename, record.extension, record.sizeBytes, record.contentHash, record.title, JSON.stringify(record.metadata), record.validationError]);
  }
  async get(id: string): Promise<UploadRecord | null> {
    const result = await this.database.query<UploadRecord>(`SELECT id, owner_profile_id AS "ownerProfileId", state,
      quarantine_name AS "quarantineName", original_filename AS "originalFilename", extension,
      size_bytes::float8 AS "sizeBytes", content_sha256 AS "contentHash", true AS "backupConfirmed", title, metadata,
      validation_error AS "validationError", reviewed_by_profile_id AS "reviewedByProfileId", media_item_id AS "mediaItemId",
      published_at::text AS "publishedAt", created_at::text AS "createdAt" FROM media_uploads WHERE id = $1`, [id]);
    return result.rows[0] ?? null;
  }
  async listReviewQueue(): Promise<UploadRecord[]> {
    const result = await this.database.query<UploadRecord>(`SELECT id, owner_profile_id AS "ownerProfileId", state,
      quarantine_name AS "quarantineName", original_filename AS "originalFilename", extension,
      size_bytes::float8 AS "sizeBytes", content_sha256 AS "contentHash", true AS "backupConfirmed", title, metadata,
      validation_error AS "validationError", reviewed_by_profile_id AS "reviewedByProfileId", media_item_id AS "mediaItemId",
      published_at::text AS "publishedAt", created_at::text AS "createdAt" FROM media_uploads
      ORDER BY created_at DESC`);
    return result.rows;
  }
  async approve(id: string, reviewerProfileId: string, source: { rootId: string; relativePath: string }): Promise<{ mediaItemId: string }> {
    return this.write(async client=>{
      if(this.sharedAdmission)await assertNoPendingPublication(client,source.rootId);
      const record = await this.selectForUpdate(client, id);
      if (!record || record.state !== 'pending' || record.validationError !== null) throw new UploadReviewError(404, 'Upload unavailable');
      const item = await client.query<{ id: string }>(`INSERT INTO media_items (id,kind,title,metadata,availability,content_sha256)
        VALUES ($1,$2,$3,$4,'missing',$5) ON CONFLICT (content_sha256) DO UPDATE SET content_sha256=EXCLUDED.content_sha256 RETURNING id`,
      [randomUUID(), record.extension === '.m4b' ? 'audiobook' : 'track', record.title, JSON.stringify(record.metadata), record.contentHash]);
      const mediaItemId = item.rows[0]!.id;
      await client.query(`INSERT INTO source_files (id,media_item_id,root_id,relative_path,content_hash,present)
        VALUES ($1,$2,$3,$4,$5,false) ON CONFLICT (root_id,relative_path)
        DO UPDATE SET media_item_id=EXCLUDED.media_item_id,content_hash=EXCLUDED.content_hash,present=false`,
      [randomUUID(), mediaItemId, source.rootId, source.relativePath, record.contentHash]);
      await client.query(`UPDATE media_uploads SET state='approved', reviewed_by_profile_id=$2, media_item_id=$3,
        approved_root_id=$4, approved_relative_path=$5, reviewed_at=CURRENT_TIMESTAMP WHERE id=$1`,
      [id, reviewerProfileId, mediaItemId, source.rootId, source.relativePath]);
      await client.query(`INSERT INTO admin_audit_events (id,actor_profile_id,action,target_type,target_id,details)
        VALUES ($1,$2,'media.upload.approved','media_upload',$3,$4)`, [randomUUID(), reviewerProfileId, id, JSON.stringify({ mediaItemId, rootId: source.rootId })]);
      return { mediaItemId };
    });
  }
  async publish(id: string, publishFile: (record: UploadRecord) => Promise<void>): Promise<{ mediaItemId: string }> {
    return this.write(async client=>{
      const record = await this.selectForUpdate(client, id);
      if (!record || record.state !== 'approved' || !record.mediaItemId || record.validationError !== null) throw new UploadReviewError(404, 'Upload unavailable');
      if (record.publishedAt) {
        return { mediaItemId: record.mediaItemId };
      }
      if(!this.sharedAdmission)await lockLibraryMediaAdmission(client);
      const target = await client.query<{ sourceRootId: string; sourceRelativePath: string }>(`SELECT approved_root_id AS "sourceRootId",
        approved_relative_path AS "sourceRelativePath" FROM media_uploads WHERE id=$1`, [id]);
      const approvedSource = target.rows[0];
      if (!approvedSource) throw new Error('Approved media source unavailable');
      if(this.sharedAdmission)await assertNoPendingPublication(client,approvedSource.sourceRootId);
      await publishFile({ ...record, ...approvedSource });
      const source = await client.query(`UPDATE source_files SET present=true WHERE media_item_id=$1 AND root_id=$2 AND relative_path=$3 AND content_hash=$4`,
        [record.mediaItemId, approvedSource.sourceRootId, approvedSource.sourceRelativePath, record.contentHash]);
      if (source.rowCount !== 1) throw new Error('Upload source unavailable');
      await client.query("UPDATE media_items SET availability='ready' WHERE id=$1", [record.mediaItemId]);
      const published = await client.query('UPDATE media_uploads SET published_at=CURRENT_TIMESTAMP WHERE id=$1 AND state=\'approved\' AND published_at IS NULL', [id]);
      if (published.rowCount !== 1) throw new Error('Upload publication unavailable');
      return { mediaItemId: record.mediaItemId };
    });
  }
  async reject(id: string, reviewerProfileId: string): Promise<void> {
    const client = await this.database.connect();
    try {
      await client.query('BEGIN');
      const record = await this.selectForUpdate(client, id);
      if (!record || record.state !== 'pending') throw new UploadReviewError(404, 'Upload unavailable');
      await client.query(`UPDATE media_uploads SET state='rejected', reviewed_by_profile_id=$2, reviewed_at=CURRENT_TIMESTAMP WHERE id=$1`, [id, reviewerProfileId]);
      await client.query(`INSERT INTO admin_audit_events (id,actor_profile_id,action,target_type,target_id,details)
        VALUES ($1,$2,'media.upload.rejected','media_upload',$3,'{}')`, [randomUUID(), reviewerProfileId, id]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  private async selectForUpdate(client: PoolClient, id: string): Promise<UploadRecord | null> {
    const result = await client.query<UploadRecord>(`SELECT id, owner_profile_id AS "ownerProfileId", state,
      quarantine_name AS "quarantineName", original_filename AS "originalFilename", extension,
      size_bytes::float8 AS "sizeBytes", content_sha256 AS "contentHash", true AS "backupConfirmed", title, metadata,
      validation_error AS "validationError", reviewed_by_profile_id AS "reviewedByProfileId", media_item_id AS "mediaItemId",
      published_at::text AS "publishedAt", created_at::text AS "createdAt" FROM media_uploads WHERE id=$1 FOR UPDATE`, [id]);
    return result.rows[0] ?? null;
  }
}
