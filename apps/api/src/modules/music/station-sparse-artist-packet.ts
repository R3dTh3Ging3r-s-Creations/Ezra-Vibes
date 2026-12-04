import type {Pool} from 'pg';
import type {StationTrack} from '../../db/repositories/media-repository.js';
import {positiveVoteWeight, rankCandidates, STATION_SHORTLIST_LIMIT, type RankedCandidate, type StationFeedback} from './station-ranking.js';

const MAX_ROWS=125_000,MAX_FEEDBACK=4_096;
export interface SparseArtistRuntimePolicy {
  readonly eligibleCap:number;
  readonly queryBudgetMs:number;
}
export function qualifySparseArtistPolicy(policy:SparseArtistRuntimePolicy|undefined):Readonly<SparseArtistRuntimePolicy>|undefined {
  // Server composition only. Absent and invalid policies admit nothing.
  if(!policy||!Number.isInteger(policy.eligibleCap)||policy.eligibleCap<26||policy.eligibleCap>MAX_ROWS||
     !Number.isInteger(policy.queryBudgetMs)||policy.queryBudgetMs<25||policy.queryBudgetMs>800)return undefined;
  return Object.freeze({eligibleCap:policy.eligibleCap,queryBudgetMs:policy.queryBudgetMs});
}
/** The startup seam admits one tested policy and no caller-configurable cap. */
export function sparseArtistPolicyFromEnvironment(environment: NodeJS.ProcessEnv): Readonly<SparseArtistRuntimePolicy> | undefined {
  const enabled = environment.MEDIA_STATION_SPARSE_ARTIST_PACKET;
  if (enabled === undefined || enabled === 'false') return undefined;
  if (enabled !== 'true') throw new Error('Invalid sparse Artist packet setting');
  return Object.freeze({ eligibleCap: 100_000, queryBudgetMs: 700 });
}
interface SparseArtistPacket {
  total:number; positive:number; artistId:string;
  positives:Pick<StationTrack,'id'|'artistId'>[];
  zeros:Buffer;
  encodedTieBytes:number;
}
interface PacketRow { total:number; positive:number; positives:SparseArtistPacket['positives']|null; zeros:string|null }
/** Unwired proof: capped UUID packet, not bounded PostgreSQL work. */
export async function packedSparseArtist(connection:Pick<Pool,'query'>,artistId:string,
  recent:ReadonlySet<string>,feedback:readonly StationFeedback[],now:Date,limit=MAX_ROWS):Promise<SparseArtistPacket|null>{
  if(!Number.isInteger(limit)||limit<26||limit>MAX_ROWS||recent.size>10||feedback.length>MAX_FEEDBACK||
     new Set(feedback.map(v=>v.mediaItemId)).size!==feedback.length||!Number.isFinite(now.getTime()))return null;
  const excluded=[...new Set([...recent,...feedback.filter(v=>v.vote==='down').map(v=>v.mediaItemId)])];
  const up=feedback.filter(v=>v.vote==='up'&&!recent.has(v.mediaItemId)&&positiveVoteWeight(now,v.updatedAt)>0).map(v=>v.mediaItemId);
  const result=await connection.query<PacketRow>(`WITH eligible AS MATERIALIZED (
      SELECT id,artist_id,CASE WHEN artist_id=$1 OR id=ANY($3::uuid[]) THEN true ELSE false END AS boost
      FROM media_items WHERE kind='track' AND availability='ready' AND NOT(id=ANY($2::uuid[])) LIMIT ($4::integer + 1)
    ), stats AS ( SELECT count(*)::integer AS total,count(*) FILTER(WHERE boost)::integer AS positive FROM eligible )
    SELECT total,positive,
      CASE WHEN total BETWEEN 26 AND $4 AND positive<25 THEN
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'artistId',artist_id)), '[]'::jsonb) FROM eligible WHERE boost) END AS positives,
      CASE WHEN total BETWEEN 26 AND $4 AND positive<25 THEN
        (SELECT encode(string_agg(uuid_send(id), ''::bytea ORDER BY id),'base64') FROM eligible WHERE NOT boost) END AS zeros
    FROM stats`,[artistId,excluded,up,limit]);
  const p=result.rows[0];
  if(!p||p.total<26||p.total>limit||p.positive<0||p.positive>=STATION_SHORTLIST_LIMIT||
     !Array.isArray(p.positives)||p.positives.length!==p.positive||typeof p.zeros!=='string')return null;
  const binaryBytes=(p.total-p.positive)*16, encoded=4*Math.ceil(binaryBytes/3);
  if(p.zeros.length<encoded||p.zeros.length>encoded+Math.ceil(encoded/76)||!/^[A-Za-z0-9+/=\n]+$/.test(p.zeros))return null;
  const zeros=Buffer.from(p.zeros,'base64');
  if(zeros.length!==binaryBytes)return null;
  return {total:p.total,positive:p.positive,artistId,positives:p.positives,zeros,encodedTieBytes:p.zeros.length};
}
function idAt(bytes:Buffer,rank:number):string {
  const h=bytes.toString('hex',rank*16,rank*16+16);
  return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
export function packedShortlist(packet:SparseArtistPacket,feedback:StationFeedback[],now:Date,random:()=>number):RankedCandidate[]{
  const asTrack=(id:string,artistId:string|null):StationTrack=>({id,artistId,kind:'track',availability:'ready',metadata:null});
  const positive=rankCandidates({tracks:packet.positives.map(r=>asTrack(r.id,r.artistId)),seed:{kind:'artist',artistId:packet.artistId},
    playlistTracks:[],moods:new Map(),feedback,now,random});
  const zeroCount=packet.total-packet.positive,slots=STATION_SHORTLIST_LIMIT-positive.length,swaps=new Map<number,number>();
  const chosen:RankedCandidate[]=[];
  for(let i=0;i<slots;i++){
    const j=i+Math.floor(random()*(zeroCount-i));
    chosen.push({track:asTrack(idAt(packet.zeros,swaps.get(j)??j),null),score:0});
    swaps.set(j,swaps.get(i)??i);
  }
  return [...positive,...chosen].sort((a,b)=>b.score-a.score||a.track.id.localeCompare(b.track.id));
}
