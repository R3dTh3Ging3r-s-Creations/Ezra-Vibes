import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { LibraryRoot } from '../library/scanner.js';
import { isUuid } from './playlists.js';
import { requireExpectedMusicProfile } from './profile-fence.js';

export interface TrackDetails {
  id: string;
  genres: string[];
  taggedYear: number | null;
  trackNumber: number | null;
  discNumber: number | null;
}
type TrackDetailsRow = { id: string; genres: string[]; taggedYear: string | null; trackNumber: string | null; discNumber: string | null };
const positiveInteger = (value: string | null, min = 1): number | null => {
  if (value === null || !/^[0-9]{1,4}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min ? parsed : null;
};

/** Ready catalog identity with one present source in a configured track library.
 * This never opens media or claims current filesystem playability. */
export function makeTrackDetailsReader(database: Pick<Pool, 'query'>, roots: readonly LibraryRoot[]) {
  const rootIds = [...new Set(roots.filter(root => root.kind === 'track' && root.purpose === 'library').map(root => root.id))];
  return async (id: string): Promise<TrackDetails | null> => {
    if (!rootIds.length || rootIds.length > 32 || !isUuid(id)) return null;
    const result = await database.query<TrackDetailsRow>(`SELECT m.id,
      ARRAY(SELECT left(m.metadata->'genres'->>n,80) FROM generate_series(0,7) n
        WHERE jsonb_typeof(m.metadata->'genres')='array'
          AND jsonb_typeof(m.metadata->'genres'->n)='string' ORDER BY n) AS genres,
      CASE WHEN jsonb_typeof(m.metadata->'year')='number' THEN left(m.metadata->>'year',5) END AS "taggedYear",
      CASE WHEN jsonb_typeof(m.metadata->'trackNumber')='number' THEN left(m.metadata->>'trackNumber',5) END AS "trackNumber",
      CASE WHEN jsonb_typeof(m.metadata->'discNumber')='number' THEN left(m.metadata->>'discNumber',5) END AS "discNumber"
      FROM media_items m WHERE m.id=$1::uuid AND m.kind='track' AND m.availability='ready'
      AND EXISTS (SELECT 1 FROM source_files s WHERE s.media_item_id=m.id AND s.present AND s.root_id=ANY($2::text[]))`, [id, rootIds]);
    const row = result.rows[0];
    if (!row) return null;
    const genres = [...new Set(row.genres.map(text => text.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).filter(Boolean))];
    return { id: row.id, genres, taggedYear: positiveInteger(row.taggedYear, 1000),
      trackNumber: positiveInteger(row.trackNumber), discNumber: positiveInteger(row.discNumber) };
  };
}

/** Optional composition only. Existing browse and old clients are untouched. */
export function registerTrackDetailsRoute(app: FastifyInstance, read: (id: string) => Promise<TrackDetails | null>) {
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/api/music/tracks/:id/details', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const member = await app.authorization.requireMember(request);
    if (!requireExpectedMusicProfile(request, reply, member.profileId)) return reply;
    if (!isUuid(request.params.id) || Object.keys(request.query).length) return reply.code(400).send({ error: 'Invalid track details request' });
    const item = await read(request.params.id.toLowerCase());
    return item ?? reply.code(404).send({ error: 'Track not found' });
  });
}
