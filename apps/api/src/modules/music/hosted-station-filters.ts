import type { Pool, PoolClient } from 'pg';
import type { CatalogRevisions } from '../library/catalog-revisions.js';
import {genreKeys,inferGenreTags,type GenreHints,type GenreTrack} from './station-genres.js';
export {genreKeys} from './station-genres.js';
import { MusicError } from './playlists.js';
import { SavedStations } from './saved-stations.js';
import { rankStationSnapshot, type StationScoreRow, type rankAndLockStationBounded } from './station-bounded-ranking.js';
import { createStationFilter, type StationFilter } from './station-filters.js';
import { chooseCandidate } from './station-ranking.js';
import { normalizeSeed, StationService, type FilterStationSeed, type QueueItem } from './stations.js';

// Hosted scans supply library years. Keep them distinct from the reviewed
// recording-year projection, including in stored seed identity and feedback.
const preset = {id:'library-tags', version:1} as const;
const playable = `m.kind='track' AND m.availability='ready'
  AND CASE WHEN jsonb_typeof(m.metadata->'duration')='number'
      THEN (m.metadata->>'duration')::numeric >= 1 ELSE true END`;
const year = `CASE WHEN (m.metadata->>'year') ~ '^(18|19|20)[0-9]{2}$'
  THEN (m.metadata->>'year')::int END`;
// A null facet means any. An unknown genre maps to the empty array, never to any.
const matching = `${playable}
  AND ($1::int IS NULL OR (${year}) BETWEEN $1 AND $1+9)
  AND ($2::text[] IS NULL OR (jsonb_typeof(m.metadata->'genres')='array'
    AND m.metadata->'genres' ?| $2) OR m.id=ANY($3::uuid[]))`;

function rule(input: unknown): StationFilter {
  const result = createStationFilter(input);
  if (!result || result.genres.length>1 || result.decades.length>1 ||
      Buffer.byteLength(result.genres[0] ?? '')>64)
    throw new MusicError(400,'Choose a genre, a decade, or one of each.');
  return result;
}
function libraryRule(seed: FilterStationSeed) {
  if (seed.preset?.id !== preset.id || seed.preset.version !== 1)
    throw new MusicError(400,'Choose a library genre or decade.');
  return rule(seed.filter);
}

type Group = {decade:number|null; tags:unknown; total:number};
type Facets = ReturnType<typeof indexGroups>;
export function indexGroups(rows: Group[]) {
  const genres = new Map<string, Set<string>>();
  const decades = new Set<number>();
  const coverage = {eligible:0,unknown:0,ambiguous:0};
  for (const {decade,tags,total} of rows) {
    if (decade !== null) { decades.add(decade); coverage.eligible+=total; }
    else coverage.unknown+=total;
    if (!Array.isArray(tags)) continue;
    for (const raw of tags) {
      if (typeof raw !== 'string' || raw.length>256) continue;
      for (const key of genreKeys(raw)) {
        if (!genres.has(key)) genres.set(key,new Set());
        genres.get(key)!.add(raw);
      }
    }
  }
  const offers = [...decades].sort((a,b)=>b-a).map(decade=>({
    label:decade+'s', seed:{kind:'filter',version:1,preset,filter:{decades:[decade],genres:[]}} as const,
  }));
  return {genres, inferred:new Map<string,string[]>(),
    credits:new Map<string,{title?:string;artist?:string}>(), capability:{contract:4,version:1,seedKinds:['filter'],yearBasis:'library',
    timeZone:'UTC',timeZoneSource:'server',coverage,decades:offers,picks:[],
    genres:[...genres.keys()].sort()} as const};
}

class HostedFilters {
  private cache?: {revision:string; facets:Promise<Facets>};
  constructor(private database:Pool, private revisions:(client:PoolClient)=>Promise<CatalogRevisions>,private hints:GenreHints) {}

  private async read(client:PoolClient) {
    // Keep the direct tag index independent of inferred evidence.
    const {rows} = await client.query<Group>(`SELECT (${year})/10*10 AS decade,
      CASE WHEN jsonb_typeof(m.metadata->'genres')='array' AND octet_length((m.metadata->'genres')::text)<=1024
        THEN m.metadata->'genres' END AS tags, count(*)::int AS total
      FROM media_items m WHERE ${playable} GROUP BY 1,2 LIMIT 8193`);
    if (rows.length>8192) throw new MusicError(503,'Station choices are temporarily unavailable.');
    const facets=indexGroups(rows);
    // Only read compact evidence on a catalog change. Bound page size and
    // working memory. A larger library still gets the full direct tag index.
    const total=facets.capability.coverage.eligible+facets.capability.coverage.unknown;
    if(total>100_000)return facets;
    const evidence:GenreTrack[]=[];
    const pageSize=2048;
    while(evidence.length<=100_000){
      const page=await client.query<GenreTrack>(`SELECT m.id,m.content_sha256 AS hash,
        left(m.metadata->>'artist',256) AS artist,left(m.metadata->>'album',256) AS album,
        left(m.effective_music_title,256) AS title,
        CASE WHEN jsonb_typeof(m.metadata->'genres')='array' AND octet_length((m.metadata->'genres')::text)<=1024
          THEN m.metadata->'genres' END AS genre,
        CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN m.metadata->'duration' END AS duration
        FROM media_items m WHERE ${playable} AND ($1::uuid IS NULL OR m.id>$1)
        ORDER BY m.id LIMIT $2`,[evidence.at(-1)?.id??null,pageSize]);
      evidence.push(...page.rows);
      if(page.rows.length<pageSize)break;
    }
    if(evidence.length!==total)return facets;
    for(const row of evidence){
      if(!row.hash)continue;
      const artist=this.hints.artists?.[row.hash],title=this.hints.titles?.[row.hash];
      if(artist||title)facets.credits.set(row.id,{title,artist});
    }
    for(const [id,reasons] of inferGenreTags(evidence,this.hints)){
      for(const {genres} of reasons)for(const key of genres){
        if(!facets.inferred.has(key))facets.inferred.set(key,[]);
        facets.inferred.get(key)!.push(id);
      }
    }
    facets.capability.genres.push(...[...facets.inferred.keys()].filter(key=>!facets.genres.has(key)));
    facets.capability.genres.sort();
    return facets;
  }
  private async facets(client:PoolClient) {
    const {music} = await this.revisions(client);
    if (!music) return this.read(client);
    if (this.cache?.revision===music) return this.cache.facets;
    const facets=this.read(client);
    this.cache={revision:music,facets};
    try { return await facets; }
    catch(error) { if (this.cache?.facets===facets) this.cache=undefined; throw error; }
  }
  async shelves() {
    const client=await this.database.connect();
    try { return (await this.facets(client)).capability; }
    finally { client.release(); }
  }
  private display<T extends {title:string;artist:string|null}>(item:T, id:string,credits:Facets['credits']):T {
    const extra=credits.get(id);
    if(!extra)return item;
    return {...item,artist:item.artist||extra.artist||null,
      title:item.title==='Untitled audio'&&extra.title?extra.title:item.title};
  }
  private async values(client:PoolClient, filter:StationFilter) {
    const {genres,inferred,credits,capability}=await this.facets(client);
    const key=filter.genres[0];
    return {credits,params:[filter.decades[0]??null,key?[...(genres.get(key)??[])]:null,key?inferred.get(key)??[]:[]],coverage:capability.coverage};
  }
  async preview(input:unknown) {
    const filter=rule(input);
    const client=await this.database.connect();
    try {
      const {params,coverage,credits}=await this.values(client,filter);
      const {rows}=await client.query<Pick<QueueItem,'mediaItemId'|'title'|'artist'> & {year:number|null; total:number}>(
        `WITH sample AS (
          SELECT m.id,m.effective_music_title,m.artist_id,${year} AS year,count(*) OVER()::int AS total
          FROM media_items m WHERE ${matching} ORDER BY m.id LIMIT 5
        ) SELECT s.id AS "mediaItemId",s.effective_music_title AS title,a.name AS artist,s.year,s.total
          FROM sample s LEFT JOIN artists a ON a.id=s.artist_id ORDER BY s.id`,params);
      const total=rows[0]?.total??0;
      return {coverage,total,hasMore:total>rows.length,items:rows.map(({total:_,...item},position)=>({
        ...this.display(item,item.mediaItemId,credits),position,album:null,duration:null,
      }))};
    } finally { client.release(); }
  }

  readonly rank:typeof rankAndLockStationBounded = async (client,input) => {
    if (input.seed.kind!=='filter') throw new Error('Expected a library station');
    const {params,credits}=await this.values(client,libraryRule(input.seed));
    // Both passes use one cursor snapshot. Keep the existing personal scores,
    // last-ten rule and bounded random tie sampling. No title data until lock.
    await client.query(`DECLARE hosted_candidates SCROLL CURSOR FOR
      WITH recent AS MATERIALIZED (
        SELECT media_item_id FROM station_queue WHERE session_id=$4 ORDER BY position DESC LIMIT 10
      ) SELECT m.id,0::int AS base,CASE WHEN f.vote='up' THEN f.updated_at END AS "upAt",
        EXISTS(SELECT 1 FROM recent WHERE media_item_id=m.id) AS recent
      FROM media_items m LEFT JOIN station_feedback f ON f.owner_profile_id=$5
        AND f.seed_key=$6 AND f.media_item_id=m.id
      WHERE ${matching} AND f.vote IS DISTINCT FROM 'down' ORDER BY m.id`,
      [...params,input.session,input.owner,input.seedKey]);
    let pass=0;
    const replay=async function*() {
      if (pass++) await client.query('MOVE ABSOLUTE 0 FROM hosted_candidates');
      while (true) {
        const {rows}=await client.query<StationScoreRow>('FETCH FORWARD 512 FROM hosted_candidates');
        yield rows;
        if (rows.length<512) break;
      }
    };
    const ranked=await rankStationSnapshot({replay,now:input.now,random:input.random});
    await client.query('CLOSE hosted_candidates');
    if (!ranked.length) return {outcome:'no-candidates'};
    const track=await input.lockWinner(chooseCandidate(ranked,input.random).id);
    if (!track || !(await client.query(`SELECT 1 FROM media_items m WHERE m.id=$4 AND ${matching}`,
      [...params,track.id])).rowCount) return {outcome:'winner-changed'};
    return {outcome:'locked',track:this.display(track,track.id,credits)};
  };
}

class HostedSavedStations extends SavedStations {
  constructor(database:Pool,private filters:HostedFilters) { super(database,{filterWrites:true}); }
  override async save(owner:string,input:Parameters<SavedStations['save']>[1]) {
    const {seed}=normalizeSeed(input.seed);
    if (seed.kind==='filter' && !(await this.filters.preview(libraryRule(seed))).total)
      throw new MusicError(422,'No songs match. Try another genre or decade.');
    return super.save(owner,input);
  }
  // The hosted role can rename a saved seed. Changing its identity is a new station.
  override async edit():Promise<never> {
    throw new MusicError(400,'Save a new station to use different filters.');
  }
}

export function hostedStationServices(database:Pool, revisions:(client:PoolClient)=>Promise<CatalogRevisions>, hints:GenreHints={}) {
  const stationFilters=new HostedFilters(database,revisions,hints);
  return {stationFilters,stations:new StationService(database,{filterPlayback:true,rankFilter:stationFilters.rank}),
    savedStations:new HostedSavedStations(database,stationFilters)};
}
