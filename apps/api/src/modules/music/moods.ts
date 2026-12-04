import type { Pool, PoolClient } from 'pg';
import type { StationTrack } from '../../db/repositories/media-repository.js';

export const moodKeys = ['calm', 'energetic', 'focused', 'melancholy', 'romantic', 'upbeat', 'unclassified'] as const;
export type MoodKey = typeof moodKeys[number];
export const baselineVersion = 1;
const aliases: Record<Exclude<MoodKey, 'unclassified'>, readonly string[]> = {
  calm: ['ambient', 'new age', 'meditation'],
  energetic: ['metal', 'punk', 'hardcore', 'edm', 'dance'],
  focused: ['classical', 'instrumental', 'soundtrack'],
  melancholy: ['blues', 'emo', 'slowcore'],
  romantic: ['love song', 'romantic'],
  upbeat: ['pop', 'disco', 'funk', 'ska'],
};
export function normalizedGenres(metadata: unknown): Set<string> {
  const genres = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as { genres?: unknown }).genres : undefined;
  if (!Array.isArray(genres)) return new Set();
  const result = new Set<string>();
  for (const tag of genres) {
    if (typeof tag !== 'string') continue;
    const value = tag.normalize('NFKC').toLowerCase().replace(/\p{P}+/gu, ' ').replace(/\s+/g, ' ').trim();
    if (value) result.add(value);
  }
  return result;
}
/** Keep the metadata baseline separate from later personal/shared corrections. */
export function baselineMood(metadata: unknown): { moodKey: MoodKey; version: number } {
  const genres = normalizedGenres(metadata);
  let leader: MoodKey = 'unclassified', maximum = 0, tied = false;
  for (const [mood, tags] of Object.entries(aliases)) {
    const score = tags.filter(tag => genres.has(tag)).length;
    if (score > maximum) { maximum = score; leader = mood as MoodKey; tied = false; }
    else if (score === maximum) tied = true;
  }
  return { moodKey: maximum && !tied ? leader : 'unclassified', version: baselineVersion };
}

function batchBaselineMood(): (metadata: unknown) => MoodKey {
  // Common genre combinations repeat across albums and collections. Reuse a
  // baseline only within this response; still read current rows and overrides.
  const baselines = new Map<string, MoodKey>();
  return (metadata: unknown): MoodKey => {
    const tags = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as { genres?: unknown }).genres : undefined;
    if (!Array.isArray(tags) || tags.length > 32 || tags.some(tag => typeof tag !== 'string' || tag.length > 256)) return baselineMood(metadata).moodKey;
    const key = JSON.stringify(tags);
    if (key.length > 2048) return baselineMood(metadata).moodKey;
    const cached = baselines.get(key);
    if (cached !== undefined) return cached;
    const mood = baselineMood(metadata).moodKey;
    if (baselines.size < 512) baselines.set(key, mood);
    return mood;
  };
}

type MoodExecutor = Pick<Pool, 'query'>;
type MoodTransactionPool = Pick<Pool, 'connect'>;
type MoodTransaction = PoolClient;

export interface MoodSnapshot {
  baselineMood: MoodKey;
  baselineVersion: number;
  moodKey: MoodKey;
  personalCorrection: MoodKey | null;
  consensus: { moodKey: MoodKey; votes: number } | null;
}

export class MoodTrackNotFoundError extends Error {
  readonly statusCode = 404;
  constructor() { super('Track not found'); this.name = 'MoodTrackNotFoundError'; }
}

export class MoodService {
  constructor(private readonly database: MoodExecutor, private readonly transactionPool?: MoodTransactionPool) {}

  async forProfile(ownerProfileId: string, trackId: string): Promise<MoodKey> {
    return (await this.snapshot(ownerProfileId, trackId)).moodKey;
  }

  /** Missing/deleted IDs are omitted; an empty input performs no query. */
  async forProfileBatch(ownerProfileId: string, trackIds: readonly string[]): Promise<Map<string, MoodKey>> {
    if (!trackIds.length) return new Map();
    const result = await this.database.query<{ id: string; metadata: unknown; personal: MoodKey | null; consensus: MoodKey | null }>(`
      SELECT m.id,jsonb_build_object('genres',m.metadata->'genres') AS metadata,c.mood_key AS personal,s.mood_key AS consensus
      FROM media_items m
      LEFT JOIN track_mood_corrections c ON c.media_item_id=m.id AND c.owner_profile_id=$1
      LEFT JOIN track_mood_consensus s ON s.media_item_id=m.id
      WHERE m.id=ANY($2::uuid[])`, [ownerProfileId, [...new Set(trackIds)]]);
    const guess = batchBaselineMood();
    return new Map(result.rows.map(row => [row.id, row.personal ?? row.consensus ?? guess(row.metadata)]));
  }

  /** Read ranking candidates and each member's mood overrides together. */
  async stationCandidatesForProfile(ownerProfileId: string): Promise<{ tracks: StationTrack[]; moods: Map<string, MoodKey> }> {
    const { rows } = await this.database.query<StationTrack & { override: MoodKey | null }>(`
      SELECT m.id,m.kind,jsonb_build_object('genres',m.metadata->'genres') AS metadata,
             m.availability,m.artist_id AS "artistId",COALESCE(c.mood_key,s.mood_key) AS override
      FROM media_items m
      LEFT JOIN track_mood_corrections c ON c.media_item_id=m.id AND c.owner_profile_id=$1
      LEFT JOIN track_mood_consensus s ON s.media_item_id=m.id
      WHERE m.kind='track' AND m.availability='ready'`, [ownerProfileId]);
    const guess = batchBaselineMood();
    const moods = new Map<string, MoodKey>();
    const tracks = rows.map(({ override, ...track }) => {
      moods.set(track.id, override ?? guess(track.metadata));
      return track;
    });
    return { tracks, moods };
  }

  async snapshot(ownerProfileId: string, trackId: string, executor: MoodExecutor = this.database): Promise<MoodSnapshot> {
    const result = await executor.query<{
      metadata: unknown;
      personal_correction: MoodKey | null;
      consensus_mood: MoodKey | null;
      consensus_votes: number | null;
    }>(`SELECT m.metadata, c.mood_key AS personal_correction,
               s.mood_key AS consensus_mood, s.votes AS consensus_votes
        FROM media_items m
        LEFT JOIN track_mood_corrections c ON c.media_item_id=m.id AND c.owner_profile_id=$1
        LEFT JOIN track_mood_consensus s ON s.media_item_id=m.id
        WHERE m.id=$2`, [ownerProfileId, trackId]);
    const row = result.rows[0];
    if (!row) throw new MoodTrackNotFoundError();
    const baseline = baselineMood(row.metadata);
    const consensus = row.consensus_mood && row.consensus_votes !== null
      ? { moodKey: row.consensus_mood, votes: Number(row.consensus_votes) }
      : null;
    return {
      baselineMood: baseline.moodKey,
      baselineVersion: baseline.version,
      moodKey: row.personal_correction ?? consensus?.moodKey ?? baseline.moodKey,
      personalCorrection: row.personal_correction,
      consensus,
    };
  }

  async correct(ownerProfileId: string, trackId: string, moodKey: MoodKey): Promise<MoodSnapshot> {
    return this.withTrackLock(ownerProfileId, trackId, async client => {
      await client.query(`INSERT INTO track_mood_corrections(owner_profile_id, media_item_id, mood_key)
        VALUES ($1, $2, $3)
        ON CONFLICT (owner_profile_id, media_item_id)
        DO UPDATE SET mood_key=EXCLUDED.mood_key, updated_at=CURRENT_TIMESTAMP`, [ownerProfileId, trackId, moodKey]);
      await this.recomputeConsensus(client, trackId);
      return this.snapshot(ownerProfileId, trackId, client);
    });
  }

  async clearCorrection(ownerProfileId: string, trackId: string): Promise<MoodSnapshot> {
    return this.withTrackLock(ownerProfileId, trackId, async client => {
      await client.query('DELETE FROM track_mood_corrections WHERE owner_profile_id=$1 AND media_item_id=$2', [ownerProfileId, trackId]);
      return this.snapshot(ownerProfileId, trackId, client);
    });
  }

  private async withTrackLock<T>(ownerProfileId: string, trackId: string, operation: (client: MoodTransaction) => Promise<T>): Promise<T> {
    if (!this.transactionPool) throw new Error('Mood corrections require a PostgreSQL pool');
    const client = await this.transactionPool.connect();
    try {
      await client.query('BEGIN');
      // Match account deletion's profile -> media lock order. Its cascade
      // trigger refreshes consensus while holding the media row lock.
      const profile = await client.query('SELECT id FROM profiles WHERE id=$1 FOR KEY SHARE', [ownerProfileId]);
      if (!profile.rows.length) throw new MoodTrackNotFoundError();
      const track = await client.query('SELECT id FROM media_items WHERE id=$1 FOR UPDATE', [trackId]);
      if (!track.rows.length) throw new MoodTrackNotFoundError();
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  private async recomputeConsensus(client: MoodTransaction, trackId: string): Promise<void> {
    await client.query('SELECT refresh_track_mood_consensus($1)', [trackId]);
  }
}
