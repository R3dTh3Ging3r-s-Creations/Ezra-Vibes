import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { reportMediaUpsertWait, type MediaUpsertFailure } from '../../modules/library/media-upsert-diagnostic.js';
import type { Pool, PoolClient } from 'pg';
import type { JsonValue, MediaItem, UUID } from '../../modules/library/media-types.js';
import type { ObservedSource, ReconcileReport } from '../../modules/library/scanner.js';

export interface MusicTrack extends MediaItem {
  artistId: UUID | null;
  albumId: UUID | null;
  artist: string | null;
  album: string | null;
}
export type StationTrack = Pick<MusicTrack, 'id' | 'kind' | 'availability' | 'artistId' | 'metadata'>;
type StationTrackDisplay = Pick<MusicTrack, 'id' | 'title' | 'metadata' | 'artist' | 'album'>;
export interface MusicLibrary {
  tracks: MusicTrack[];
  artists: { id: UUID; name: string }[];
  albums: { id: UUID; title: string; artistId: UUID | null }[];
}

export type MusicResource = 'tracks' | 'artists' | 'albums';
export interface MusicPageQuery { limit: number; artistId?: string; albumId?: string; search?: string; after?: { title: string; id: string } }
export interface MusicTrackSummary { id: string; title: string; artistId: string | null; albumId: string | null; artist: string | null; album: string | null; availability: 'ready'; durationSeconds: number | null; artworkReference: string | null }
export interface MusicArtistSummary { id: string; name: string }
export interface MusicAlbumSummary { id: string; title: string; artistId: string | null; artist: string | null }
export type MusicSummary = MusicTrackSummary | MusicArtistSummary | MusicAlbumSummary;

// Leave substantial room for JSONB's textual formatting. PostgreSQL checks
// its exact encoded size as a final guard, including numeric expansion.
const SNAPSHOT_INPUT_LIMIT = 1024 * 1024;
const SNAPSHOT_BATCH_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_BATCH_COUNT = 100;
function boundedSnapshot(metadata: JsonValue): { metadata: JsonValue; truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(metadata)) <= SNAPSHOT_INPUT_LIMIT) return { metadata, truncated: false };
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const compact = { ...metadata };
    delete compact.chapters;
    if (Buffer.byteLength(JSON.stringify(compact)) <= SNAPSHOT_INPUT_LIMIT) return { metadata: compact, truncated: true };
  }
  return { metadata: {}, truncated: true };
}

/** Shared catalog metadata only. Physical source paths never leave this API. */
export class ManagedGroupingHistoryLimitExceeded extends Error {}
export class MediaRepository {
  constructor(private readonly database: Pool, private readonly upsertWait?: (notice:MediaUpsertFailure)=>void) {}
  async create(input: Omit<MediaItem, 'id'>): Promise<MediaItem> {
    const result = await this.database.query<MediaItem>(
      `INSERT INTO media_items (id, kind, title, metadata, availability)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, kind, title, metadata, availability`,
      [randomUUID(), input.kind, input.title, JSON.stringify(input.metadata), input.availability]);
    return result.rows[0]!;
  }
  /** Internal complete scoring pool; display fields are read only for the chosen track. */
  async stationCandidates(connection: Pick<Pool, 'query'> = this.database, projection: 'genres' | 'artist' = 'genres'): Promise<StationTrack[]> {
    const metadata = projection === 'artist' ? 'NULL' : "jsonb_build_object('genres',m.metadata->'genres')";
    return (await connection.query<StationTrack>(`SELECT m.id,m.kind,
      ${metadata} AS metadata,
      m.availability,m.artist_id AS "artistId"
      FROM media_items m WHERE m.kind='track' AND m.availability='ready'`)).rows;
  }
  async playlistStationCandidates(connection: Pick<Pool, 'query'>, ids: readonly UUID[]): Promise<StationTrack[]> {
    return (await connection.query<StationTrack>(`SELECT m.id,m.kind,
      jsonb_build_object('genres',m.metadata->'genres') AS metadata,
      m.availability,m.artist_id AS "artistId"
      FROM media_items m WHERE m.kind='track' AND m.availability='ready'
      AND m.id=ANY($1::uuid[])`,[ids])).rows;
  }
  async artistStationCandidates(
    connection: Pick<Pool, 'query'>, artistId: UUID, excludedIds: readonly UUID[], limit: number, positiveVotes: readonly UUID[] = [],
  ): Promise<StationTrack[]> {
    // No genre affinity applies to an artist seed. Do not fetch extra metadata
    // for this probe; the selected row is re-read under the availability lock.
    return (await connection.query<StationTrack>(`SELECT m.id,m.kind,NULL AS metadata,
      m.availability,m.artist_id AS "artistId"
      FROM media_items m WHERE m.kind='track' AND m.availability='ready'
      AND m.artist_id=$1 AND NOT (m.id=ANY($2::uuid[]))
      ${positiveVotes.length ? `UNION ALL
      SELECT m.id,m.kind,NULL AS metadata,m.availability,m.artist_id AS "artistId"
      FROM media_items m WHERE m.kind='track' AND m.availability='ready'
      AND m.artist_id IS DISTINCT FROM $1 AND m.id=ANY($4::uuid[])` : ''} LIMIT $3`,
    positiveVotes.length ? [artistId, excludedIds, limit, positiveVotes] : [artistId, excludedIds, limit])).rows;
  }
  async lockStationTrack(client: PoolClient, id: UUID): Promise<StationTrackDisplay | null> {
    const result = await client.query<StationTrackDisplay>(`SELECT m.id,m.effective_music_title AS title,
      jsonb_build_object('duration',m.metadata->'duration') AS metadata,a.name AS artist,b.title AS album
      FROM media_items m LEFT JOIN artists a ON a.id=m.artist_id LEFT JOIN albums b ON b.id=m.album_id
      WHERE m.id=$1 AND m.kind='track' AND m.availability='ready' FOR SHARE OF m`, [id]);
    return result.rows[0] ?? null;
  }
  async browseMusic(filters: { artistId?: string; albumId?: string; search?: string }, connection: Pick<Pool, 'query'> = this.database): Promise<MusicLibrary> {
    const tracks = await connection.query<MusicTrack>(`SELECT m.id,m.kind,m.effective_music_title AS title,m.metadata,m.availability,m.artist_id AS "artistId",m.album_id AS "albumId",a.name AS artist,b.title AS album
      FROM media_items m LEFT JOIN artists a ON a.id=m.artist_id LEFT JOIN albums b ON b.id=m.album_id
      WHERE m.kind='track' AND m.availability='ready' AND ($1::uuid IS NULL OR m.artist_id=$1) AND ($2::uuid IS NULL OR m.album_id=$2)
      AND ($3::text IS NULL OR strpos(lower(concat_ws(' ',m.effective_music_title,a.name,b.title)),lower($3))>0) ORDER BY m.effective_music_title,m.id`,
    [filters.artistId ?? null, filters.albumId ?? null, filters.search ?? null]);
    const artists = await connection.query<MusicLibrary['artists'][number]>(`SELECT a.id,a.name FROM artists a
      WHERE EXISTS (SELECT 1 FROM media_items m WHERE m.artist_id=a.id AND m.kind='track' AND m.availability='ready') ORDER BY a.name,a.id`);
    const albums = await connection.query<MusicLibrary['albums'][number]>(`SELECT a.id,a.title,a.artist_id AS "artistId" FROM albums a
      WHERE EXISTS (SELECT 1 FROM media_items m WHERE m.album_id=a.id AND m.kind='track' AND m.availability='ready') ORDER BY a.title,a.id`);
    return { tracks: tracks.rows, artists: artists.rows, albums: albums.rows };
  }
  /** Keyset pagination uses the exact same C collation for predicates and ordering.
   * The sort key is the first 256 Unicode characters plus UUID. Full titles are
   * returned unchanged; the bounded expression also avoids B-tree size limits.
   * The anchor need not still exist. Changes ahead of it may appear; changes behind
   * it require a refresh. This is intentionally not a frozen catalog snapshot.
   */
  async musicPage(resource: MusicResource, query: MusicPageQuery, entityId?: string): Promise<MusicSummary[]> {
    const track = resource === 'tracks', artist = resource === 'artists';
    const title = artist ? 'a.name' : track ? 'm.effective_music_title' : 'b.title';
    const id = track ? 'm.id' : artist ? 'a.id' : 'b.id';
    const from = track ? 'media_items m LEFT JOIN artists a ON a.id=m.artist_id LEFT JOIN albums b ON b.id=m.album_id'
      : artist ? 'artists a' : 'albums b LEFT JOIN artists a ON a.id=b.artist_id';
    const select = track ? `m.id,m.effective_music_title AS title,m.artist_id AS "artistId",m.album_id AS "albumId",a.name AS artist,b.title AS album,m.availability,
      CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN (m.metadata->>'duration')::double precision ELSE NULL END AS "durationSeconds",
      CASE WHEN (m.metadata->'artwork'->0->>'reference') ~ '^embedded-sha256:[0-9a-f]{64}$' THEN m.metadata->'artwork'->0->>'reference' ELSE NULL END AS "artworkReference"`
      : artist ? 'a.id,a.name' : 'b.id,b.title,b.artist_id AS "artistId",a.name AS artist';
    const ready = track ? "m.kind='track' AND m.availability='ready'" : `EXISTS (SELECT 1 FROM media_items m WHERE m.${artist ? 'artist_id=a.id' : 'album_id=b.id'} AND m.kind='track' AND m.availability='ready')`;
    const search = track ? "concat_ws(' ',m.effective_music_title,a.name,b.title)" : artist ? 'a.name' : "concat_ws(' ',b.title,a.name)";
    const artistFilter = track ? 'm.artist_id' : artist ? 'a.id' : 'b.artist_id';
    const result = await this.database.query<MusicSummary>(`SELECT ${select} FROM ${from} WHERE ${ready}
      AND ($1::uuid IS NULL OR ${artistFilter}=$1) AND ($2::uuid IS NULL OR ${track ? 'm.album_id' : artist ? 'NULL::uuid' : 'b.id'}=$2)
      AND ($3::text IS NULL OR strpos(lower(${search}),lower($3))>0)
      AND ($4::text IS NULL OR (left(${title},256) COLLATE "C",${id})>($4::text COLLATE "C",$5::uuid))
      AND ($6::uuid IS NULL OR ${id}=$6) ORDER BY left(${title},256) COLLATE "C",${id} LIMIT $7`,
    [query.artistId ?? null, query.albumId ?? null, query.search ?? null, query.after?.title ?? null, query.after?.id ?? null, entityId ?? null, query.limit + 1]);
    return result.rows;
  }
  async getById(id: UUID): Promise<MediaItem | null> {
    const result = await this.database.query<MediaItem>('SELECT id, kind, title, metadata, availability FROM media_items WHERE id = $1', [id]);
    return result.rows[0] ?? null;
  }
  async updateSourceState(id: UUID, state: MediaItem['availability']): Promise<void> {
    await this.database.query('UPDATE media_items SET availability = $1 WHERE id = $2', [state, id]);
  }

  /** Snapshot replacement is atomic. A single database lock also serializes
   * different roots, so shared hashes cannot split into separate logical items.
   * Never delete catalog rows or owner-scoped state during reconciliation.
   */
  async reconcileSources(rootId: string, entries: readonly ObservedSource[], actorProfileId: UUID, afterReconcile?: (rootId: string, client: PoolClient) => Promise<void>, onSource?: (processed:number) => void): Promise<ReconcileReport> {
    const client = await this.database.connect();
    try {
      await client.query('BEGIN');
      const report = await this.reconcileSourcesInTransaction(client, rootId, entries, actorProfileId, afterReconcile, onSource);
      await client.query('COMMIT');
      return report;
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }

  /** The caller owns an active transaction. For a filesystem scan it must also
   * own library-media-admission until this work and the transaction commit are
   * complete. Keep lock order: media-admission, then library-reconciliation. */
  async reconcileSourcesInTransaction(client: PoolClient, rootId: string, entries: Iterable<ObservedSource>|AsyncIterable<ObservedSource>, actorProfileId: UUID, afterReconcile?: (rootId: string, client: PoolClient) => Promise<void>, onSource?: (processed:number) => void,
    managedGroupingHistoryLimit?: number, additive=false): Promise<ReconcileReport> {
      if(managedGroupingHistoryLimit!==undefined&&(!Number.isSafeInteger(managedGroupingHistoryLimit)||managedGroupingHistoryLimit<1||managedGroupingHistoryLimit>50_000))
        throw Error('Invalid managed grouping history limit');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
      // The current walk cap does not bound old path identities. Reject a large
      // retained set before making temp rows, taking its row locks or changing presence.
      if(managedGroupingHistoryLimit!==undefined){
        const result=await client.query<{over_limit:boolean}>(`SELECT EXISTS (
          SELECT 1 FROM source_files WHERE root_id=$1 ORDER BY relative_path OFFSET $2 LIMIT 1
        ) AS over_limit`,[rootId,managedGroupingHistoryLimit]);
        if(result.rows[0]?.over_limit!==false)throw new ManagedGroupingHistoryLimitExceeded('Managed grouping historical source limit exceeded');
      }
      // Keep both root-sized sets in PostgreSQL. Capture old path identities
      // before any upsert so repeated observations still compare to the same baseline.
      await client.query(`CREATE TEMP TABLE ezra_reconcile_previous(
        relative_path text PRIMARY KEY, source_id uuid NOT NULL, media_item_id uuid NOT NULL
      ) ON COMMIT DROP`);
      await client.query(`CREATE TEMP TABLE ezra_reconcile_observed(
        id uuid PRIMARY KEY
      ) ON COMMIT DROP`);
      await client.query(`CREATE TEMP TABLE ezra_reconcile_seen_sources(
        id uuid PRIMARY KEY
      ) ON COMMIT DROP`);
      // Preserve the historical snapshot and row locks, but do not toggle the
      // presence of paths that this scan will see again.
      let afterPath: string|null = null;
      while (!additive) {
        const next: {last_path:string|null} = (await client.query<{last_path:string|null}>(`
          WITH page AS MATERIALIZED (
            SELECT id,relative_path,media_item_id FROM source_files
            WHERE root_id=$1 AND ($2::text IS NULL OR relative_path>$2)
            ORDER BY relative_path LIMIT 500 FOR UPDATE
          ), retained AS (
            INSERT INTO pg_temp.ezra_reconcile_previous(relative_path,source_id,media_item_id)
            SELECT relative_path,id,media_item_id FROM page
          )
          SELECT (SELECT relative_path FROM page ORDER BY relative_path DESC LIMIT 1) AS last_path`,[rootId,afterPath])).rows[0]!;
        if(next.last_path===null)break;
        afterPath=next.last_path;
      }
      let created = 0, duplicates = 0, replaced = 0, processed = 0;
      type Snapshot = { sourceId:string; contentHash:string; kind:string; title:string; metadata:JsonValue; truncated:boolean };
      let snapshots: Snapshot[] = [], snapshotBytes = 0;
      const snapshotIds = new Set<string>();
      const flushSnapshots = async () => {
        if (!snapshots.length) return;
        await client.query(`INSERT INTO source_metadata_snapshots(source_file_id,content_hash,kind,title,metadata,metadata_truncated)
          SELECT x."sourceId",x."contentHash",x.kind,x.title,
            CASE WHEN octet_length(COALESCE(x.metadata,'null'::jsonb)::text)<=2097152 THEN COALESCE(x.metadata,'null'::jsonb) ELSE '{}'::jsonb END,
            x.truncated OR octet_length(COALESCE(x.metadata,'null'::jsonb)::text)>2097152
          FROM jsonb_to_recordset($1::jsonb) AS x("sourceId" uuid,"contentHash" text,kind text,title text,metadata jsonb,truncated boolean)
          ON CONFLICT(source_file_id) DO UPDATE SET content_hash=EXCLUDED.content_hash,kind=EXCLUDED.kind,title=EXCLUDED.title,
            metadata=EXCLUDED.metadata,metadata_truncated=EXCLUDED.metadata_truncated,observed_at=CURRENT_TIMESTAMP`, [JSON.stringify(snapshots)]);
        snapshots = []; snapshotBytes = 0; snapshotIds.clear();
      };
      for await (const entry of entries) {
        let artistId: UUID | null = null, albumId: UUID | null = null;
        const metadata = entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata) ? entry.metadata : {};
        if (entry.kind === 'track') {
          const artist = typeof metadata.artist === 'string' ? metadata.artist.trim().replace(/\s+/g, ' ') : '';
          const album = typeof metadata.album === 'string' ? metadata.album.trim().replace(/\s+/g, ' ') : '';
          if (artist) artistId = (await client.query<{ id: UUID }>(`INSERT INTO artists (id,name) VALUES ($1,$2)
            ON CONFLICT (normalized_name) DO UPDATE SET id=artists.id RETURNING id`, [randomUUID(), artist])).rows[0]!.id;
          if (album) albumId = (await client.query<{ id: UUID }>(`INSERT INTO albums (id,title,artist_id) VALUES ($1,$2,$3)
            ON CONFLICT (artist_id,normalized_name) DO UPDATE SET id=albums.id RETURNING id`, [randomUUID(), album, artistId])).rows[0]!.id;
        }
        const proposed = randomUUID();
        const parameters = [proposed, entry.kind, entry.title, JSON.stringify(entry.metadata), entry.contentHash, artistId, albumId];
        const started = this.upsertWait ? performance.now() : 0;
        let item;
        try {
          item = await client.query<{ id: string }>(`INSERT INTO media_items (id, kind, title, metadata, availability, content_sha256, artist_id, album_id)
          VALUES ($1,$2,$3,$4,'ready',$5,$6,$7) ON CONFLICT (content_sha256) DO UPDATE SET
            artist_id=CASE WHEN media_items.kind=EXCLUDED.kind THEN EXCLUDED.artist_id ELSE media_items.artist_id END,
            album_id=CASE WHEN media_items.kind=EXCLUDED.kind THEN EXCLUDED.album_id ELSE media_items.album_id END,
            metadata=CASE WHEN media_items.kind=EXCLUDED.kind THEN EXCLUDED.metadata ELSE media_items.metadata END RETURNING id`,
          parameters);
        } catch (error) {
          if (this.upsertWait) reportMediaUpsertWait(this.upsertWait,error,performance.now()-started);
          throw error;
        }
        const id = item.rows[0]!.id;
        if (id === proposed) created++;
        const observation = await client.query<{duplicate: boolean; old_id: UUID|null}>(`
          WITH record AS (
            INSERT INTO pg_temp.ezra_reconcile_observed (id) VALUES ($1) ON CONFLICT DO NOTHING
          )
          SELECT EXISTS(SELECT 1 FROM source_files s WHERE s.media_item_id = $1 AND s.present
            AND (s.root_id <> $3 OR EXISTS(SELECT 1 FROM pg_temp.ezra_reconcile_seen_sources seen WHERE seen.id=s.id))) AS duplicate,
            ${additive?"(SELECT media_item_id FROM source_files WHERE root_id=$3 AND relative_path=$2)":"(SELECT media_item_id FROM pg_temp.ezra_reconcile_previous WHERE relative_path = $2)"} AS old_id`,
          [id, entry.relativePath, rootId]);
        const {duplicate, old_id: oldId} = observation.rows[0]!;
        if (duplicate) duplicates++;
        if (oldId && oldId !== id) {
          replaced++;
          await client.query('INSERT INTO pg_temp.ezra_reconcile_observed VALUES($1) ON CONFLICT DO NOTHING',[oldId]);
          await client.query(`INSERT INTO admin_audit_events (id, actor_profile_id, action, target_type, target_id, details)
            VALUES ($1,$2,'library.source_replaced','media_item',$3,$4)`, [randomUUID(), actorProfileId, oldId, JSON.stringify({ rootId, replacementItemId: id })]);
        }
        // The source row ID identifies the path, not the media hash. A
        // subsequent observation may replace the media at this same path.
        const source = await client.query<{id:string}>(`WITH upserted AS (
          INSERT INTO source_files (id, media_item_id, root_id, relative_path, content_hash, present)
          VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT (root_id, relative_path)
          DO UPDATE SET media_item_id = EXCLUDED.media_item_id, content_hash = EXCLUDED.content_hash, present = true RETURNING id
        ), recorded AS (
          INSERT INTO pg_temp.ezra_reconcile_seen_sources(id) SELECT id FROM upserted ON CONFLICT DO NOTHING
        ) SELECT id FROM upserted`,
        [randomUUID(), id, rootId, entry.relativePath, entry.contentHash]);
        const snapshot = { sourceId:source.rows[0]!.id, contentHash:entry.contentHash, kind:entry.kind, title:entry.title, ...boundedSnapshot(entry.metadata) };
        const bytes = Buffer.byteLength(JSON.stringify(snapshot)) + 1;
        if (snapshots.length && (snapshots.length >= SNAPSHOT_BATCH_COUNT || snapshotBytes + bytes > SNAPSHOT_BATCH_BYTES || snapshotIds.has(snapshot.sourceId))) await flushSnapshots();
        snapshots.push(snapshot); snapshotBytes += bytes; snapshotIds.add(snapshot.sourceId);
        processed++;
        // Diagnostic observers must never change transaction outcome.
        try { onSource?.(processed); } catch { /* ignore observer failure */ }
      }
      await flushSnapshots();
      // The iterator finished successfully. Mark only unseen historical paths
      // missing, using bounded pages inside the same catalog transaction.
      afterPath = null;
      while (!additive) {
        const next: {last_path:string|null} = (await client.query<{last_path:string|null}>(`
          WITH page AS MATERIALIZED (
            SELECT relative_path,source_id FROM pg_temp.ezra_reconcile_previous
            WHERE $2::text IS NULL OR relative_path>$2
            ORDER BY relative_path LIMIT 500
          ), cleared AS (
            UPDATE source_files s SET present=false FROM page
            WHERE s.id=page.source_id AND s.root_id=$1 AND s.present
              AND NOT EXISTS (SELECT 1 FROM pg_temp.ezra_reconcile_seen_sources seen WHERE seen.id=page.source_id)
          )
          SELECT (SELECT relative_path FROM page ORDER BY relative_path DESC LIMIT 1) AS last_path`,[rootId,afterPath])).rows[0]!;
        if(next.last_path===null)break;
        afterPath=next.last_path;
      }
      await client.query(`INSERT INTO pg_temp.ezra_reconcile_observed (id)
        SELECT media_item_id FROM pg_temp.ezra_reconcile_previous ON CONFLICT DO NOTHING`);
      let missing = 0;
      let afterId: UUID|null = null;
      for (;;) {
        const page: {last_id: UUID|null; missing: number} = (await client.query<{last_id: UUID|null; missing: number}>(`
          WITH page AS MATERIALIZED (
            SELECT id FROM pg_temp.ezra_reconcile_observed
            WHERE id > COALESCE($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
               OR ($1 IS NULL AND id = '00000000-0000-0000-0000-000000000000'::uuid)
            ORDER BY id LIMIT 2000
          ), marked_missing AS (
            UPDATE media_items m SET availability = 'missing' FROM page
            WHERE m.id = page.id AND m.availability = 'ready'
              AND NOT EXISTS (SELECT 1 FROM source_files s WHERE s.media_item_id = m.id AND s.present)
            RETURNING m.id
          ), restored AS (
            UPDATE media_items m SET availability = 'ready' FROM page
            WHERE m.id = page.id AND m.availability = 'missing'
              AND EXISTS (SELECT 1 FROM source_files s WHERE s.media_item_id = m.id AND s.present)
          )
          SELECT (SELECT id FROM page ORDER BY id DESC LIMIT 1) AS last_id,
            (SELECT count(*)::int FROM marked_missing) AS missing`, [afterId])).rows[0]!;
        if (!page.last_id) break;
        missing += page.missing;
        afterId = page.last_id;
      }
      // Release relation names before invoking callers which may reconcile another
      // root in this transaction; rollback and commit clean them up on failure.
      await client.query('DROP TABLE pg_temp.ezra_reconcile_observed, pg_temp.ezra_reconcile_seen_sources, pg_temp.ezra_reconcile_previous');
      const report = { created, duplicates, replaced, missing };
      await client.query(`INSERT INTO admin_audit_events (id, actor_profile_id, action, target_type, details)
        VALUES ($1,$2,'library.scan_completed','library_root',$3)`, [randomUUID(), actorProfileId, JSON.stringify({ rootId, ...report })]);
      if (afterReconcile) await afterReconcile(rootId, client);
      return report;
  }
}
