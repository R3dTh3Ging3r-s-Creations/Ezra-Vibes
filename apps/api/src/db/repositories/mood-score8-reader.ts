import type {Pool,PoolClient} from 'pg';
import {baselineVersion,type MoodKey} from '../../modules/music/moods.js';
import type {MoodScore8Proof} from '../../modules/music/mood-score8-selector.js';

const limit=128;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const policy='baseline-'+baselineVersion;
type Database=Pick<Pool|PoolClient,'query'>;
const gate=`
 SELECT s.content_revision::text AS revision
 FROM station_mood_projection_state s
 JOIN station_mood_projection_activation a ON a.version=s.version AND a.generation=s.generation
 WHERE s.version=$1 AND s.generation=$2 AND s.seeded
 AND NOT EXISTS(SELECT FROM station_mood_projection_dirty)
`;
export type MoodScore8Birth=Readonly<{policy:string;revision:string;mood:MoodKey;orderedIds:readonly string[]}>;
const loadedBases=new WeakSet<MoodScore8Birth>();
type SelectorOverride=MoodScore8Proof['overrides'][number];
type WireVote={mediaItemId:string;vote:'up'|'down';updatedAt:string};
type Wire={revision:string;overrides:SelectorOverride[];votes:WireVote[];recent:string[]};
const valid=(generation:string,revision?:string)=>uuid.test(generation)&&(revision===undefined||/^(0|[1-9][0-9]*)$/.test(revision));

/** Inactive reader. Generation must come from the external, verified operator
 * pin. A caller still owns exact statement-plan, lock and hydration qualification.
 * It never uses a capped prefix as a complete result. */
export class MoodScore8Reader{
 constructor(private readonly database:Database){}
 async loadBasis(generation:string,mood:MoodKey):Promise<MoodScore8Birth|null>{
  if(!valid(generation))return null;
  const {rows:[row]}=await this.database.query<{revision:string;ids:string[]}>(`
   WITH gate AS MATERIALIZED (${gate})
   SELECT gate.revision, ARRAY(
    SELECT p.item_id FROM station_mood_projection p
    WHERE p.version=$1 AND p.baseline=$3 AND p.has_two_genres
    ORDER BY p.item_id LIMIT 100001
   ) AS ids FROM gate`,[baselineVersion,generation,mood]);
  if(!row||row.ids.length>100000)return null;
  const basis=Object.freeze({policy,revision:generation+':'+row.revision,mood,orderedIds:Object.freeze(row.ids)});
  loadedBases.add(basis);
  return basis;
 }

 async read(generation:string,basis:MoodScore8Birth,owner:string,session:string,seedKey:string,now:Date):Promise<MoodScore8Proof|null>{
  const prefix=generation+':',revision=basis.revision.slice(prefix.length);
  if(!loadedBases.has(basis)||basis.policy!==policy||!basis.revision.startsWith(prefix)||!valid(generation,revision)||
     !uuid.test(owner)||!uuid.test(session)||!Number.isFinite(now.getTime())||seedKey!=='mood:'+basis.mood)return null;
  const {rows:[row]}=await this.database.query<Wire>(`
   WITH gate AS MATERIALIZED (${gate}),
   permit AS MATERIALIZED (
    SELECT revision FROM gate
    WHERE revision=$3 AND EXISTS(
     SELECT FROM station_sessions WHERE id=$5 AND owner_profile_id=$4 AND seed_key=$6 AND active)
   ),
   personal AS MATERIALIZED (
    SELECT c.media_item_id AS id,c.mood_key FROM permit
    CROSS JOIN LATERAL (
     SELECT media_item_id,mood_key FROM track_mood_corrections
     WHERE owner_profile_id=$4 ORDER BY media_item_id LIMIT $7
    ) c
   ),
   consensus AS MATERIALIZED (
    SELECT c.media_item_id AS id,c.mood_key FROM permit
    CROSS JOIN LATERAL (
     SELECT media_item_id,mood_key FROM track_mood_consensus ORDER BY media_item_id LIMIT $7
    ) c
   ),
   recent AS MATERIALIZED (
    SELECT q.media_item_id AS id FROM permit
    CROSS JOIN LATERAL (
     SELECT media_item_id FROM station_queue WHERE session_id=$5 ORDER BY position DESC LIMIT 10
    ) q
   ),
   votes AS MATERIALIZED (
    SELECT v.* FROM permit CROSS JOIN LATERAL (
     SELECT media_item_id AS "mediaItemId",vote,updated_at AS "updatedAt" FROM station_feedback
     WHERE owner_profile_id=$4 AND seed_key=$6 ORDER BY media_item_id LIMIT $7
    ) v
   ),
   changes AS MATERIALIZED (SELECT id FROM personal UNION SELECT id FROM consensus)
   SELECT permit.revision,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.item_id,'ready',true,
      'normalizedGenreCount', CASE WHEN p.has_two_genres THEN 2 WHEN p.has_genre THEN 1 ELSE 0 END,
      'baseline',p.baseline,'personal',c.mood_key,'consensus',s.mood_key))
     FROM changes x JOIN station_mood_projection p ON p.item_id=x.id AND p.version=$1
     LEFT JOIN personal c ON c.id=x.id LEFT JOIN consensus s ON s.id=x.id),'[]') AS overrides,
    COALESCE((SELECT jsonb_agg(to_jsonb(votes)) FROM votes),'[]') AS votes,
    ARRAY(SELECT DISTINCT id FROM recent) AS recent
   FROM permit
   WHERE (SELECT count(*) FROM personal) < $7 AND (SELECT count(*) FROM consensus) < $7
     AND (SELECT count(*) FROM changes)+(SELECT count(*) FROM votes)+(SELECT count(DISTINCT id) FROM recent) < $7
  `,[baselineVersion,generation,revision,owner,session,seedKey,limit+1]);
  if(!row||row.revision!==revision)return null;
  return {policy,revision:basis.revision,mood:basis.mood,coverage:'complete',precedence:'complete',feedback:'complete',
   overrides:row.overrides,votes:row.votes.map(vote=>({...vote,updatedAt:new Date(vote.updatedAt)})),recent:new Set(row.recent),now:new Date(now)};
 }
}
