import type {PoolClient} from 'pg';
import {normalizedAudioExtension} from '../media/format-policy.js';
import {samePublicationGenerations,type PersistedGeneration,type PublicationGenerations} from './mount-generation.js';
import {ResumableUploadError} from './resumable-session-store.js';

type Reservation={sessionId:string;rootId:string;rootIdentity:string;relativePath:string;contentHash:string};
type Row=PersistedGeneration & {session_id:string;root_id:string;root_identity:string;relative_path:string;content_sha256:string};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const rootPattern=/^[a-z0-9][a-z0-9-]{0,63}$/;
const decoded=(row:Row):Reservation=>({sessionId:row.session_id,rootId:row.root_id,rootIdentity:row.root_identity,relativePath:row.relative_path,contentHash:row.content_sha256});

/**
 * Fail closed for a catalog mutator without full publication-reservation support.
 * Call only after acquiring LibraryMediaAdmission on this transaction.
 */
export async function assertNoPendingPublication(client:Pick<PoolClient,'query'>,rootId:string):Promise<void>{
 if(!rootPattern.test(rootId))throw new ResumableUploadError('invalid');
 const pending=await client.query('SELECT 1 FROM resumable_upload_publication_reservations WHERE root_id=$1 UNION ALL SELECT 1 FROM audiobook_upload_group_reservations WHERE root_id=$1 LIMIT 1',[rootId]);
 if(pending.rowCount!==0)throw new ResumableUploadError();
}

/** Private primitive, not wired to production. Callers must already hold the
 * shared physical admission fence and the DB admission transaction until
 * commit; `isAbsent` must verify the pinned configured root and exact path.
 * The callback must not follow links or delete files. It is not an HTTP API. */
export class PublicationReservations {
 private validate(root:string,identity:string){if(!rootPattern.test(root)||typeof identity!=='string'||identity.length<1||identity.length>256)throw new ResumableUploadError('invalid');}
 async reserve(client:PoolClient,sessionId:string,root:string,identity:string,isAbsent:(relativePath:string)=>Promise<boolean>,generation?:PublicationGenerations):Promise<Reservation>{
  this.validate(root,identity);if(!uuid.test(sessionId))throw new ResumableUploadError('invalid');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('publication-reservation-budget'))");
  const existing=await client.query<Row>('SELECT * FROM resumable_upload_publication_reservations WHERE session_id=$1 FOR UPDATE',[sessionId]);
  if(existing.rows[0]){const row=decoded(existing.rows[0]);if(row.rootId!==root||row.rootIdentity!==identity||!samePublicationGenerations(existing.rows[0],generation))throw new ResumableUploadError();return row;}
  const approved=await client.query<{filename:string;kind:string;content_sha256:string}>(`SELECT s.filename,s.kind,s.content_sha256 FROM resumable_upload_sessions s JOIN resumable_upload_reviews r ON r.session_id=s.id AND r.owner_profile_id=s.owner_profile_id WHERE s.id=$1 AND s.status='approved_unpublished' AND r.status='approved_unpublished' AND s.assembly_reserved FOR UPDATE OF s,r`,[sessionId]);
  const row=approved.rows[0];if(!row)throw new ResumableUploadError();const extension=normalizedAudioExtension(row.filename);if(!extension||row.kind==='track'&&extension==='.m4b')throw new ResumableUploadError();const path=`${sessionId}${extension}`;
  if((await client.query('SELECT 1 FROM source_files WHERE root_id=$1 AND relative_path=$2',[root,path])).rowCount||!await isAbsent(path))throw new ResumableUploadError();
  if(Number((await client.query<{n:string}>('SELECT count(*) AS n FROM resumable_upload_publication_reservations')).rows[0]!.n)>=1000)throw new ResumableUploadError();
  const saved=await client.query<Row>(`INSERT INTO resumable_upload_publication_reservations(session_id,root_id,root_identity,relative_path,content_sha256,root_generation,quarantine_generation) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[sessionId,root,identity,path,row.content_sha256,generation?.root??null,generation?.quarantine??null]);return decoded(saved.rows[0]!);
 }
 /** A scanner must abort, rather than mark a previously cataloged source
  * absent, when it encounters a reservation/catalog inconsistency. */
 async excluded(client:PoolClient,root:string,identity:string,generation?:PublicationGenerations):Promise<string[]>{
  this.validate(root,identity);const rows=await client.query<Row>('SELECT * FROM resumable_upload_publication_reservations WHERE root_id=$1 ORDER BY relative_path LIMIT 1001',[root]);
  if(rows.rows.length>1000||rows.rows.some(row=>row.root_identity!==identity||!samePublicationGenerations(row,generation)))throw new ResumableUploadError();
  if((await client.query(`SELECT 1 FROM source_files s JOIN resumable_upload_publication_reservations r ON r.root_id=s.root_id AND r.relative_path=s.relative_path WHERE r.root_id=$1 LIMIT 1`,[root])).rowCount)throw new ResumableUploadError();
  return rows.rows.map(row=>row.relative_path);
 }
 /** Only clears an exact reservation after a trusted root check proves that
  * the final path is absent; it never unlinks or replaces a file. */
 async releaseAbsent(client:PoolClient,sessionId:string,root:string,identity:string,isAbsent:(relativePath:string)=>Promise<boolean>,generation?:PublicationGenerations):Promise<boolean>{
  this.validate(root,identity);if(!uuid.test(sessionId))throw new ResumableUploadError('invalid');await client.query("SELECT pg_advisory_xact_lock(hashtext('publication-reservation-budget'))");
  const result=await client.query<Row>('SELECT * FROM resumable_upload_publication_reservations WHERE session_id=$1 FOR UPDATE',[sessionId]);const row=result.rows[0];if(!row)return false;
  if(row.root_id!==root||row.root_identity!==identity||!samePublicationGenerations(row,generation)||(await client.query('SELECT 1 FROM source_files WHERE root_id=$1 AND relative_path=$2',[root,row.relative_path])).rowCount||(await client.query('SELECT 1 FROM resumable_upload_publications WHERE session_id=$1',[sessionId])).rowCount||!await isAbsent(row.relative_path))throw new ResumableUploadError();
  await client.query('DELETE FROM resumable_upload_publication_reservations WHERE session_id=$1',[sessionId]);return true;
 }
}
