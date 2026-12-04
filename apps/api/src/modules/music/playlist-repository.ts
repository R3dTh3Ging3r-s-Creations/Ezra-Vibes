import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { MusicError, type Playlist, type PlaylistItem, type PlaylistSummary } from './playlists.js';

export class PlaylistRepository {
  /** An optional connection participates in the caller's existing transaction. */
  constructor(private readonly database: Pool, private readonly connection?: PoolClient) {}

  async list(owner: string): Promise<PlaylistSummary[]> {
    return (await (this.connection ?? this.database).query<PlaylistSummary>(
      'SELECT id, name FROM playlists WHERE owner_profile_id=$1 ORDER BY created_at, id', [owner])).rows;
  }
  async create(owner: string, name: string): Promise<PlaylistSummary> {
    return (await (this.connection ?? this.database).query<PlaylistSummary>(
      'INSERT INTO playlists (id,owner_profile_id,name) VALUES ($1,$2,$3) RETURNING id,name', [randomUUID(), owner, name])).rows[0]!;
  }
  async get(owner: string, id: string): Promise<Playlist> {
    return this.transaction(owner, id, async (client, playlist) => ({
      ...playlist,
      items: (await client.query<PlaylistItem>(`SELECT i.id, i.media_item_id AS "mediaItemId", m.effective_music_title AS title, m.availability,
        m.artist_id AS "artistId", m.album_id AS "albumId", a.name AS artist, b.title AS album,
        CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN
          CASE WHEN (m.metadata->>'duration')::numeric BETWEEN 0 AND 315360000 THEN (m.metadata->>'duration')::double precision ELSE NULL END
        ELSE NULL END AS "durationSeconds"
        FROM playlist_items i JOIN media_items m ON m.id=i.media_item_id
        LEFT JOIN artists a ON a.id=m.artist_id LEFT JOIN albums b ON b.id=m.album_id
        WHERE i.playlist_id=$1 ORDER BY i.position`, [id])).rows,
    }));
  }
  /** Station affinity needs membership, not order or display metadata. */
  async stationMembership(owner: string, id: string): Promise<Set<string>> {
    return this.transaction(owner, id, async client => {
      const result = await client.query<{ mediaItemId: string }>(
        'SELECT DISTINCT media_item_id AS "mediaItemId" FROM playlist_items WHERE playlist_id=$1', [id]);
      return new Set(result.rows.map(row => row.mediaItemId));
    });
  }
  private async transaction<T>(owner: string, id: string, operation: (client: PoolClient, playlist: PlaylistSummary) => Promise<T>): Promise<T> {
    const client = this.connection ?? await this.database.connect();
    try {
      if (!this.connection) await client.query('BEGIN');
      // Serialize every edit with parent deletion and concurrent additions/reorders.
      const result = await client.query<PlaylistSummary>(
        'SELECT id,name FROM playlists WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE', [id, owner]);
      if (!result.rows[0]) throw new MusicError(404, 'Playlist not found');
      const value = await operation(client, result.rows[0]);
      if (!this.connection) await client.query('COMMIT');
      return value;
    } catch (error) { if (!this.connection) await client.query('ROLLBACK'); throw error; }
    finally { if (!this.connection) client.release(); }
  }
  async rename(owner: string, id: string, name: string): Promise<PlaylistSummary> {
    return this.transaction(owner, id, async client => (await client.query<PlaylistSummary>(
      'UPDATE playlists SET name=$1 WHERE id=$2 AND owner_profile_id=$3 RETURNING id,name', [name, id, owner])).rows[0]!);
  }
  async delete(owner: string, id: string): Promise<{ deleted: true }> {
    return this.transaction(owner, id, async client => {
      await client.query('DELETE FROM playlists WHERE id=$1 AND owner_profile_id=$2', [id, owner]);
      return { deleted: true };
    });
  }
  async add(owner: string, id: string, mediaItemId: string): Promise<Playlist> {
    await this.transaction(owner, id, async client => {
      const track = await client.query("SELECT id FROM media_items WHERE id=$1 AND kind='track' AND availability='ready'", [mediaItemId]);
      if (!track.rowCount) throw new MusicError(400, 'Track unavailable');
      await client.query(`INSERT INTO playlist_items (id,playlist_id,media_item_id,position)
        SELECT $1,$2,$3,COALESCE(MAX(position)+1,0) FROM playlist_items WHERE playlist_id=$2`, [randomUUID(), id, mediaItemId]);
    });
    return this.get(owner, id);
  }
  async remove(owner: string, id: string, itemId: string): Promise<Playlist> {
    await this.transaction(owner, id, async client => {
      const result = await client.query('DELETE FROM playlist_items WHERE id=$1 AND playlist_id=$2', [itemId, id]);
      if (!result.rowCount) throw new MusicError(404, 'Playlist item not found');
    });
    return this.get(owner, id);
  }
  async reorder(owner: string, id: string, itemIds: string[], expectedItemIds?: string[]): Promise<Playlist> {
    await this.transaction(owner, id, async client => {
      const rows = (await client.query<{ id: string }>('SELECT id FROM playlist_items WHERE playlist_id=$1 ORDER BY position', [id])).rows;
      // The current order is compared while holding the playlist lock, not
      // during the earlier display load. Keep existing tabs compatible.
      if (expectedItemIds && (rows.length !== expectedItemIds.length || rows.some((row, index) => row.id !== expectedItemIds[index]))) {
        throw new MusicError(409, 'Playlist changed in another tab. Refresh the playlist to see its current order.');
      }
      const requested = new Set(itemIds);
      if (rows.length !== itemIds.length || requested.size !== rows.length || rows.some(row => !requested.has(row.id))) {
        throw new MusicError(400, 'Expected every playlist item exactly once');
      }
      await client.query(`UPDATE playlist_items AS item SET position=(ordered.ordinality-1)::integer
        FROM unnest($2::uuid[]) WITH ORDINALITY AS ordered(id, ordinality)
        WHERE item.playlist_id=$1 AND item.id=ordered.id`, [id, itemIds]);
    });
    return this.get(owner, id);
  }
}
