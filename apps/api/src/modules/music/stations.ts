import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { MediaRepository } from '../../db/repositories/media-repository.js';
import { PlaylistRepository } from './playlist-repository.js';
import { Playlists, MusicError, isUuid, type Playlist } from './playlists.js';
import type {OptionalMoodScore8Candidate} from './mood-score8-station-candidate.js';
import { MoodService, moodKeys, normalizedGenres, type MoodKey } from './moods.js';
import { packedShortlist, packedSparseArtist, qualifySparseArtistPolicy, type SparseArtistRuntimePolicy } from './station-sparse-artist-packet.js';
import { createSparseArtistObservation, type SparseArtistProbeOutcome } from './station-sparse-artist-observation.js';
import type {rankAndLockStationBounded} from './station-bounded-ranking.js';
import type {rankAndLockArtistSnapshot} from './station-artist-pg-cursor.js';
import { chooseCandidate, positiveVoteWeight, rankCandidates, STATION_SHORTLIST_LIMIT, type StationFeedback } from './station-ranking.js';

import {createStationFilter,type StationFilter} from './station-filters.js';

const ARTIST_PROBE_LIMIT = 4_096;
const PLAYLIST_PROBE_LIMIT = 4_096;
const LEGACY_QUEUE_LIMIT = 5_000;

export type FilterStationSeed = {kind:'filter';version:1;filter:StationFilter;preset?:{id:string;version:1}};
export type StationSeed = FilterStationSeed | { kind: 'artist'; artistId: string } | { kind: 'playlist'; playlistId: string } | { kind: 'mood'; moodKey: MoodKey };
export interface QueueItem { position: number; mediaItemId: string; title: string; artist: string | null; album: string | null; duration: number | null }
export interface StationSession { id: string; seed: StationSeed; currentPosition: number; current: QueueItem | null; queue: QueueItem[]; currentVote: 'up' | 'down' | null; exhausted?: true; queuePage?: {previousCursor:string|null;nextCursor:string|null} }
interface SessionRow { id: string; seed: StationSeed; seedKey: string; currentPosition: number }
export class NoStationTracksError extends MusicError {
  readonly code = 'NO_STATION_TRACKS';
  constructor() { super(422, 'No approved music tracks are available'); }
}
export class StationUpgradeRequiredError extends MusicError {
 readonly code='UPGRADE_REQUIRED';
 constructor(){super(409,'Refresh Ezra Vibes to use rule stations.');}
}
export function normalizeSeed(value: unknown): { seed: StationSeed; seedKey: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length < 2) throw new MusicError(400, 'Invalid station seed');
  const input = value as Record<string, unknown>;
  if(input.kind==='filter'){
    if(input.version!==1||Object.keys(input).some(key=>!['kind','version','filter','preset'].includes(key)))throw new MusicError(400,'Invalid station seed');
    const filter=createStationFilter(input.filter);
    if(!filter)throw new MusicError(400,'Choose at least one valid era or genre');
    let preset:FilterStationSeed['preset'];
    if(Object.hasOwn(input,'preset')){
      const value=input.preset;
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2||!('id' in value)||!('version' in value)||
       value.version!==1||typeof value.id!=='string'||!/^[a-z][a-z0-9-]{0,63}$/.test(value.id))throw new MusicError(400,'Invalid station preset');
      preset={id:value.id,version:1};
    }
    const seed:FilterStationSeed={kind:'filter',version:1,filter,...(preset?{preset}:{})};
    return {seed,seedKey:'filter:1:'+createHash('sha256').update(JSON.stringify(seed)).digest('hex')};
  }
  if(Object.keys(input).length!==2)throw new MusicError(400,'Invalid station seed');
  if (input.kind === 'artist' && isUuid(input.artistId)) {
    const artistId = input.artistId.toLowerCase(); return { seed: { kind: 'artist', artistId }, seedKey: `artist:${artistId}` };
  }
  if (input.kind === 'playlist' && isUuid(input.playlistId)) {
    const playlistId = input.playlistId.toLowerCase(); return { seed: { kind: 'playlist', playlistId }, seedKey: `playlist:${playlistId}` };
  }
  if (input.kind === 'mood' && moodKeys.includes(input.moodKey as MoodKey)) {
    const moodKey = input.moodKey as MoodKey; return { seed: { kind: 'mood', moodKey }, seedKey: `mood:${moodKey}` };
  }
  throw new MusicError(400, 'Invalid station seed');
}

export class StationService {
  private readonly filterPlayback:boolean;
  private readonly rankFilter?: typeof rankAndLockStationBounded;
  private readonly rankBounded?: typeof rankAndLockStationBounded;
  private readonly random: () => number;
  private readonly now: () => Date;
  private readonly moods?: MoodService;
  private readonly rankArtistCursor?: typeof rankAndLockArtistSnapshot;
  private readonly rankArtistCursorOnRetry: boolean;
  private readonly rankArtistFeedbackLimit?:128;
  private readonly sparseArtistPolicy?: Readonly<SparseArtistRuntimePolicy>;
  private readonly sparseArtistObservation?: ReturnType<typeof createSparseArtistObservation>;
  private readonly moodScore8?: OptionalMoodScore8Candidate;
  constructor(private readonly database: Pool, options: { rankFilter?:typeof rankAndLockStationBounded; filterPlayback?:true; rankBounded?: typeof rankAndLockStationBounded; random?: () => number; now?: () => Date; moods?: MoodService; sparseArtistPolicy?: SparseArtistRuntimePolicy; rankArtistCursor?:typeof rankAndLockArtistSnapshot; rankArtistCursorOnRetry?:boolean; rankArtistFeedbackLimit?:128; moodScore8?: OptionalMoodScore8Candidate } = {}) {
    this.rankBounded=options.rankBounded;
    this.rankFilter=options.rankFilter;
    this.filterPlayback=options.filterPlayback===true&&!!(options.rankFilter || options.rankBounded);
    this.moodScore8=options.moodScore8;
    this.random = options.random ?? Math.random; this.now = options.now ?? (() => new Date()); this.moods = options.moods;
    // No default, environment switch or request-driven injection.
    this.rankArtistCursor=options.rankArtistCursor;
    this.rankArtistCursorOnRetry=options.rankArtistCursorOnRetry===true;
    this.rankArtistFeedbackLimit=options.rankArtistFeedbackLimit;
    if(this.rankArtistFeedbackLimit!==undefined&&(this.rankArtistFeedbackLimit!==128||!this.rankArtistCursor))throw Error('Invalid bounded Artist feedback configuration');
    // Only trusted server composition can supply a policy. Absent an
    // explicit startup opt-in, normal composition supplies none.
    this.sparseArtistPolicy = qualifySparseArtistPolicy(options.sparseArtistPolicy);
    if (this.sparseArtistPolicy) this.sparseArtistObservation = createSparseArtistObservation();
  }
  /** Bridge guard runs before any mutation by a client without contract 4.
   * Seeds are immutable in sessions. Missing/foreign IDs retain route behavior. */
  async requireLegacyClientCompatibility(owner:string,id:string):Promise<void>{
    const row=(await this.database.query<{seed:unknown}>('SELECT seed FROM station_sessions WHERE owner_profile_id=$1 AND id=$2 AND active',[owner,id])).rows[0];
    if(row&&normalizeSeed(row.seed).seed.kind==='filter')throw new StationUpgradeRequiredError();
  }
  /** Internal read-only seam. Never add this to public health or signed Member output. */
  readSparseArtistObservation() {
    return this.sparseArtistObservation?.snapshot();
  }
  /** Profile lock serializes start with advance/feedback, including concurrent tabs. */
  private async transaction<T>(owner: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.database.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM profiles WHERE id=$1 FOR NO KEY UPDATE', [owner]);
      const result = await operation(client); await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  private async active(client: PoolClient, owner: string, id: string): Promise<SessionRow> {
    const result = await client.query<SessionRow>(`SELECT id,seed,seed_key AS "seedKey",current_position AS "currentPosition"
      FROM station_sessions WHERE id=$1 AND owner_profile_id=$2 AND active FOR UPDATE`, [id, owner]);
    if (!result.rows[0]) throw new MusicError(404, 'Station not found');
    this.requireFilterPlayback(result.rows[0].seed);
    return result.rows[0];
  }
  private requireFilterPlayback(seed:StationSeed):void{
    if(seed.kind==='filter'&&!this.filterPlayback)throw new MusicError(503,'Rule stations are unavailable here. Your saved rule is retained.');
  }
  // A hosted queue can carry a recognized title for an otherwise untitled
  // file. A later catalog correction must still take precedence on every read.
  private queueTitle(){
    return this.rankFilter
      ? "COALESCE(NULLIF(m.effective_music_title,'Untitled audio'),q.title,m.effective_music_title)"
      : 'COALESCE(m.effective_music_title,q.title)';
  }
  private async queue(client: PoolClient, id: string): Promise<QueueItem[]> {
    // Old tabs require a complete queue, never a truncated one. One extra
    // row detects overflow. Modern tabs use the independent keyset page.
    const result = await client.query<QueueItem>(`WITH limited AS MATERIALIZED (
      SELECT position,media_item_id,title,artist,album,duration FROM station_queue
      WHERE session_id=$1 ORDER BY position LIMIT $2
    )
    SELECT q.position,q.media_item_id AS "mediaItemId",${this.queueTitle()} AS title,q.artist,q.album,q.duration
      FROM limited q LEFT JOIN media_items m ON m.id=q.media_item_id ORDER BY q.position`, [id, LEGACY_QUEUE_LIMIT + 1]);
    if (result.rows.length > LEGACY_QUEUE_LIMIT) throw new MusicError(409, 'Ezra Vibes was updated. Refresh this page, then try again.');
    return result.rows;
  }
  private async session(client: PoolClient, row: SessionRow, owner: string, bounded = false): Promise<StationSession> {
    this.requireFilterPlayback(row.seed);
    const page = bounded ? await this.readQueuePage(client, row.id, row.currentPosition > 25 ? { after: row.currentPosition - 26 } : undefined) : null;
    const queue = page ? page.items : await this.queue(client, row.id);
    const current = queue.find(item=>item.position===row.currentPosition);
    const vote = current ? await client.query<{ vote: 'up' | 'down' }>('SELECT vote FROM station_feedback WHERE owner_profile_id=$1 AND seed_key=$2 AND media_item_id=$3', [owner, row.seedKey, current.mediaItemId]) : null;
    const currentVote=vote?.rows[0]?.vote??null,exhausted=!current||currentVote==='down';
    return { id: row.id, seed: row.seed, currentPosition: row.currentPosition, current:exhausted?null:current, queue, currentVote, ...(exhausted?{exhausted:true as const}:{}), ...(page ? { queuePage: { previousCursor: page.previousCursor, nextCursor: page.nextCursor } } : {}) };
  }
  async start(owner: string, input: StationSeed, allowExhausted = true, bounded = false): Promise<StationSession> {
    const { seed, seedKey } = normalizeSeed(input);
    this.requireFilterPlayback(seed);
    return this.transaction(owner, async client => {
      if (seed.kind === 'artist' && !(await client.query('SELECT id FROM artists WHERE id=$1', [seed.artistId])).rowCount) throw new MusicError(404, 'Artist not found');
      await client.query('UPDATE station_sessions SET active=false WHERE owner_profile_id=$1 AND active', [owner]);
      const row: SessionRow = { id: randomUUID(), seed, seedKey, currentPosition: 0 };
      await client.query('INSERT INTO station_sessions(id,owner_profile_id,seed_key,seed) VALUES($1,$2,$3,$4)', [row.id, owner, seedKey, JSON.stringify(seed)]);
      try { await this.append(client, owner, row, 0); }
      catch(error){
        if(!(error instanceof NoStationTracksError))throw error;
        // Keep an empty station only when it has exclusions the listener can
        // inspect and undo; a truly empty library retains its typed 422.
        const excluded=await client.query("SELECT 1 FROM station_feedback WHERE owner_profile_id=$1 AND seed_key=$2 AND vote='down' LIMIT 1",[owner,seedKey]);
        if(!excluded.rowCount)throw error;
      }
      const session = await this.session(client, row, owner, bounded);
      if (!session.current && !allowExhausted) throw new MusicError(409, 'Ezra Vibes was updated. Refresh this page, then try again.');
      return session;
    });
  }
  async get(owner: string, id: string, bounded = false): Promise<StationSession> {
    return this.transaction(owner, async client => this.session(client, await this.active(client, owner, id), owner, bounded));
  }
  async current(owner: string, bounded = false): Promise<StationSession | null> {
    return this.transaction(owner, async client => {
      const result = await client.query<SessionRow>(`SELECT id,seed,seed_key AS "seedKey",current_position AS "currentPosition"
        FROM station_sessions WHERE owner_profile_id=$1 AND active FOR UPDATE`, [owner]);
      return result.rows[0] ? this.session(client, result.rows[0], owner, bounded) : null;
    });
  }
  /** Keyset history for newer clients; the legacy session contract stays intact. */
  async queuePage(owner: string, id: string, cursor?: { before?: number; after?: number }): Promise<{items: QueueItem[]; previousCursor: string | null; nextCursor: string | null}> {
    return this.transaction(owner, async client => {
      await this.active(client, owner, id);
      return this.readQueuePage(client, id, cursor);
    });
  }
  private async readQueuePage(client: PoolClient, id: string, cursor?: { before?: number; after?: number }): Promise<{items: QueueItem[]; previousCursor: string | null; nextCursor: string | null}> {
      const backwards = cursor?.before !== undefined;
      const bound = backwards ? cursor!.before : cursor?.after;
      const condition = bound === undefined ? '' : backwards ? 'AND q.position < $2' : 'AND q.position > $2';
      const order = backwards ? 'DESC' : 'ASC';
      const rows = (await client.query<QueueItem>(`SELECT q.position,q.media_item_id AS "mediaItemId",${this.queueTitle()} AS title,q.artist,q.album,q.duration
        FROM station_queue q LEFT JOIN media_items m ON m.id=q.media_item_id
        WHERE q.session_id=$1 ${condition} ORDER BY q.position ${order} LIMIT 50`, bound === undefined ? [id] : [id, bound])).rows;
      if (backwards) rows.reverse();
      if (!rows.length) return { items: rows, previousCursor: null, nextCursor: null };
      const first = rows[0]!.position, last = rows[rows.length - 1]!.position;
      const boundaries = await client.query<{ earlier: boolean; later: boolean }>(`SELECT
        EXISTS(SELECT 1 FROM station_queue WHERE session_id=$1 AND position<$2) AS earlier,
        EXISTS(SELECT 1 FROM station_queue WHERE session_id=$1 AND position>$3) AS later`, [id, first, last]);
      return { items: rows, previousCursor: boundaries.rows[0]!.earlier ? String(first) : null, nextCursor: boundaries.rows[0]!.later ? String(last) : null };
  }
  private async optionalSparseArtist(client:PoolClient, artistId:string, recent:ReadonlySet<string>,
    feedback:StationFeedback[], now:Date) {
    const policy=this.sparseArtistPolicy;
    if(!policy)return null;
    const finish = this.sparseArtistObservation?.begin();
    let outcome: SparseArtistProbeOutcome = 'control-failed';
    try {
      // A database error aborts the statement’s transaction context. Only a
      // successfully restored savepoint can enter the original stock read.
      await client.query('SAVEPOINT station_sparse_artist_proof');
      let packet;
      try {
        const previous=(await client.query<{ms:number}>("SELECT setting::int AS ms FROM pg_settings WHERE name='statement_timeout'")).rows[0]?.ms;
        if(!Number.isSafeInteger(previous)||previous===undefined||previous<0)throw Error('Cannot qualify local probe budget');
        const budget=previous===0?policy.queryBudgetMs:Math.min(previous,policy.queryBudgetMs);
        await client.query("SELECT set_config('statement_timeout',$1,true)",[String(budget)]);
        packet=await packedSparseArtist(client,artistId,recent,feedback,now,policy.eligibleCap);
        await client.query("SELECT set_config('statement_timeout',$1,true)",[String(previous)]);
      }
      catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT station_sparse_artist_proof');
        await client.query('RELEASE SAVEPOINT station_sparse_artist_proof');
        const canceled = error instanceof Error && 'code' in error && error.code === '57014';
        outcome = canceled ? 'fallback-timeout-or-cancel' : 'fallback-error';
        return null;
      }
      await client.query('RELEASE SAVEPOINT station_sparse_artist_proof');
      outcome = packet ? 'packed-hit' : 'fallback-abstained';
      return packet;
    } finally {
      finish?.(outcome);
    }
  }
  private async append(client: PoolClient, owner: string, row: SessionRow, position: number): Promise<QueueItem> {
    // A hosted library-tag rule has its own query. Leave the other seeds on their existing path.
    const rank = row.seed.kind === 'filter' ? this.rankFilter ?? this.rankBounded : this.rankBounded;
    if(rank){
      const media=new MediaRepository(this.database);
      for(let attempt=0;attempt<3;attempt++){
        const selected=await rank(client,{owner,session:row.id,seed:row.seed,seedKey:row.seedKey,
          now:this.now(),random:this.random,lockWinner:id=>media.lockStationTrack(client,id)});
        if(selected.outcome==='locked')return this.enqueue(client,owner,row,position,selected.track);
        if(selected.outcome==='no-candidates')throw new NoStationTracksError();
        if(selected.outcome==='unavailable')throw new MusicError(503,'Bounded station selection is unavailable. Retry in a moment.');
        // Only an authoritative winner lock miss permits another snapshot.
        // A thrown post-draw failure aborts this transaction without rerolling.
      }
      throw new MusicError(503,'Music library is changing. Retry the station in a moment.');
    }
    if(row.seed.kind==='filter')throw new MusicError(503,'Rule stations require bounded selection.');
    // Validate ownership under the same playlist lock, even with an empty catalog.
    const playlistIds = row.seed.kind === 'playlist'
      ? await new PlaylistRepository(this.database, client).stationMembership(owner, row.seed.playlistId)
      : new Set<string>();
    const media = new MediaRepository(this.database);
    // The optional Mood proof reads the exact bounded feedback and recent
    // inputs in its snapshot. Load stock inputs only if that path abstains
    // or loses the authoritative winner lock, then reuse them on retries.
    const readStockInputs=async()=>{
      const boundedArtistFeedback=row.seed.kind==='artist'&&this.rankArtistFeedbackLimit===128;
      const feedback = (await client.query<StationFeedback>(`SELECT media_item_id AS "mediaItemId",vote,updated_at AS "updatedAt"
        FROM station_feedback WHERE owner_profile_id=$1 AND seed_key=$2${boundedArtistFeedback?' LIMIT 129':''}`, [owner, row.seedKey])).rows;
      if(boundedArtistFeedback&&feedback.length>128)throw new MusicError(503,'Bounded station selection is unavailable. Retry in a moment.');
      const recent = new Set((await client.query<{ id: string }>('SELECT media_item_id AS id FROM station_queue WHERE session_id=$1 ORDER BY position DESC LIMIT 10', [row.id])).rows.map(item => item.id));
      const artistExcluded = row.seed.kind === 'artist' && feedback.length <= ARTIST_PROBE_LIMIT
        ? [...new Set([...recent, ...feedback.filter(vote => vote.vote === 'down').map(vote => vote.mediaItemId)])]
        : undefined;
      const playlistProbe = row.seed.kind === 'playlist' && playlistIds.size >= STATION_SHORTLIST_LIMIT && playlistIds.size <= PLAYLIST_PROBE_LIMIT
        ? {ids:[...playlistIds],down:new Set(feedback.filter(vote=>vote.vote==='down').map(vote=>vote.mediaItemId))}
        : undefined;
      return {feedback,recent,artistExcluded,playlistProbe};
    };
    let stockInputs:Awaited<ReturnType<typeof readStockInputs>>|undefined;
    let track;
    // Bound the number of complete library reads while this transaction
    // holds the member's station lock and a PostgreSQL connection.
    for (let attempt = 0; attempt < 3; attempt++) {
      if(attempt===0&&row.seed.kind==='mood'&&!this.moods&&this.moodScore8){
        const admitted=await this.moodScore8.select({client,owner,session:row.id,seedKey:row.seedKey,mood:row.seed.moodKey,now:this.now(),random:this.random});
        if(admitted){
          const winner=chooseCandidate(admitted,this.random);
          // Revalidate bounded current availability without replacing the
          // original draw. Only the ordinary winner lock is authoritative;
          // a nonwinner's readiness cannot invalidate the snapshot scores.
          await this.moodScore8.hydrate(client,admitted.map(candidate=>candidate.track.id));
          track=await media.lockStationTrack(client,winner.id);
          if(track)break;
          continue; // Existing lock-miss retry budget, now using the oracle.
        }
      }
      const {feedback,recent,artistExcluded,playlistProbe}=stockInputs??=await readStockInputs();
      const joined = row.seed.kind === 'mood' && !this.moods
        ? await new MoodService(client).stationCandidatesForProfile(owner) : undefined;
      const now=this.now();
      let artist = row.seed.kind === 'artist' && artistExcluded
        ? await media.artistStationCandidates(client, row.seed.artistId, artistExcluded, ARTIST_PROBE_LIMIT + 1)
        : undefined;
      if(row.seed.kind==='artist'&&artistExcluded&&artist&&artist.length<STATION_SHORTLIST_LIMIT){
        const matches=new Set(artist.map(track=>track.id));
        const boosts=feedback.filter(vote=>vote.vote==='up'&&!recent.has(vote.mediaItemId)&&
          !matches.has(vote.mediaItemId)&&positiveVoteWeight(now,vote.updatedAt)>0).map(vote=>vote.mediaItemId);
        if(artist.length+boosts.length>=STATION_SHORTLIST_LIMIT){
          // Re-read the entire positive-score pool together in one snapshot.
          // Include all qualifying upvotes because a concurrent catalog edit
          // can reassign an artist match between the two reads.
          const matchingUpvotes=feedback.filter(vote=>vote.vote==='up'&&matches.has(vote.mediaItemId)&&
            positiveVoteWeight(now,vote.updatedAt)>0).map(vote=>vote.mediaItemId);
          artist=await media.artistStationCandidates(client,row.seed.artistId,artistExcluded,ARTIST_PROBE_LIMIT+1,[...boosts,...matchingUpvotes]);
        }
      }
      // Either artist matches dominate every upvote and fill the shortlist,
      // or the combined probe contains every positive fresh score. Never
      // truncate the cutoff tie or substitute the recent fallback pool.
      const exactArtist = artist && artist.length >= STATION_SHORTLIST_LIMIT && artist.length <= ARTIST_PROBE_LIMIT;
      const playlist = playlistProbe ? await media.playlistStationCandidates(client, playlistProbe.ids) : undefined;
      // A ready member with an artist scores at least 9, or 10 with two own genres.
      // Every ready member contributes its own tags to the reference set.
      // Any non-member scores at most 8 (artist 3 + genre 4 + upvote at most 1).
      // Keep ALL ready playlist rows for affinity and ties, including downvoted/recent and artistless references.
      const exactPlaylist = playlist && playlistProbe &&
        playlist.filter(member=>!recent.has(member.id) && !playlistProbe.down.has(member.id) &&
          (member.artistId || normalizedGenres(member.metadata).size >= 2)).length >= STATION_SHORTLIST_LIMIT;
      const packed = this.sparseArtistPolicy && row.seed.kind === 'artist' && artist &&
        artist.length < STATION_SHORTLIST_LIMIT
        ? await this.optionalSparseArtist(client,row.seed.artistId,recent,feedback,now) : null;
      if((attempt===0||this.rankArtistCursorOnRetry)&&!packed&&!exactArtist&&row.seed.kind==='artist'&&this.rankArtistCursor){
        const cursor=await this.rankArtistCursor(client,{artistId:row.seed.artistId,feedback,recent,now,random:this.random,
          lockWinner:id=>media.lockStationTrack(client,id)});
        if(cursor.outcome==='locked'){track=cursor.track;break;}
        if(cursor.outcome==='no-candidates')throw new NoStationTracksError();
        if(cursor.outcome==='winner-changed')continue; // same remaining stock retry budget
        // Only a pre-draw unavailable result may use stock in this attempt.
      }
      let ranked;
      if(packed) ranked=packedShortlist(packed,feedback,now,this.random);
      else {
        const tracks = joined?.tracks ?? (exactArtist && artist ? artist : exactPlaylist ? playlist : await media.stationCandidates(client, row.seed.kind === 'artist' ? 'artist' : 'genres'));
        const playlistTracks = playlistIds.size ? tracks.filter(track => playlistIds.has(track.id)) : [];
        const moods = joined?.moods ?? (row.seed.kind === 'mood' && this.moods
          ? await this.moods.forProfileBatch(owner, tracks.map(track => track.id)) : new Map<string, MoodKey>());
        ranked=rankCandidates({ tracks, seed: row.seed, playlistTracks, moods, feedback, recent, random: this.random, now });
      }
      if (!ranked.length) throw new NoStationTracksError();
      const candidate = chooseCandidate(ranked, this.random);
      // Lock availability and read the current display metadata in the same query.
      track = await media.lockStationTrack(client, candidate.id);
      if (track) break;
    }
    if (!track) throw new MusicError(503, 'Music library is changing. Retry the station in a moment.');
    return this.enqueue(client,owner,row,position,track);
  }
  private async enqueue(client:PoolClient,owner:string,row:SessionRow,position:number,track:NonNullable<Awaited<ReturnType<MediaRepository['lockStationTrack']>>>):Promise<QueueItem>{
    const metadata = track.metadata && typeof track.metadata === 'object' && !Array.isArray(track.metadata) ? track.metadata : {};
    const duration = typeof metadata.duration === 'number' && Number.isFinite(metadata.duration) && metadata.duration >= 0 ? metadata.duration : null;
    const item: QueueItem = { position, mediaItemId: track.id, title: track.title, artist: track.artist, album: track.album, duration };
    await client.query('INSERT INTO station_queue(session_id,position,media_item_id,title,artist,album,duration) VALUES($1,$2,$3,$4,$5,$6,$7)', [row.id, position, item.mediaItemId, item.title, item.artist, item.album, item.duration]);
    await client.query('UPDATE station_sessions SET current_position=$1 WHERE id=$2 AND owner_profile_id=$3', [position, row.id, owner]);
    return item;
  }
  async advance(owner: string, id: string, expectedPosition: number): Promise<QueueItem> {
    return this.transaction(owner, async client => {
      const row = await this.active(client, owner, id);
      if (expectedPosition < row.currentPosition) {
        const current=(await this.session(client,row,owner,true)).current;
        if(!current)throw new NoStationTracksError();
        return current;
      }
      if (expectedPosition !== row.currentPosition) throw new MusicError(409, 'Station position changed');
      return this.next(client, owner, row);
    });
  }
  async feedback(owner: string, id: string, trackId: string, vote: 'up' | 'down', expectedPosition: number): Promise<{ current: QueueItem | null; skipped: boolean; exhausted?: true }> {
    return this.transaction(owner, async client => {
      const row = await this.active(client, owner, id), current = (await this.session(client, row, owner, true)).current;
      if (row.currentPosition !== expectedPosition || !current || current.mediaItemId !== trackId.toLowerCase()) throw new MusicError(409, 'Only the current station track can be rated');
      await client.query(`INSERT INTO station_feedback(owner_profile_id,seed_key,media_item_id,vote,updated_at) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(owner_profile_id,seed_key,media_item_id) DO UPDATE SET vote=EXCLUDED.vote,updated_at=EXCLUDED.updated_at`, [owner, row.seedKey, current.mediaItemId, vote, this.now()]);
      if(vote!=='down')return {current,skipped:false};
      try{return {current:await this.next(client,owner,row),skipped:true};}
      catch(error){if(error instanceof NoStationTracksError)return {current:null,skipped:true,exhausted:true};throw error;}
    });
  }

  async previous(owner: string, id: string, expectedPosition: number, bounded = false): Promise<StationSession> {
    return this.transaction(owner, async client => {
      const row = await this.active(client, owner, id);
      if (row.currentPosition !== expectedPosition) throw new MusicError(409, 'Station position changed');
      const result = await client.query<{position:number}>(`SELECT position FROM station_queue q WHERE session_id=$1 AND position<$2 AND NOT EXISTS (
        SELECT 1 FROM station_feedback f WHERE f.owner_profile_id=$3 AND f.seed_key=$4 AND f.media_item_id=q.media_item_id AND f.vote='down') ORDER BY position DESC LIMIT 1`, [id,row.currentPosition,owner,row.seedKey]);
      if (!result.rows[0]) throw new MusicError(409, 'No earlier eligible station track');
      const position=result.rows[0].position;
      await client.query('UPDATE station_sessions SET current_position=$1 WHERE id=$2 AND owner_profile_id=$3', [position,id,owner]);
      return this.session(client,{...row,currentPosition:position},owner,bounded);
    });
  }

  private async next(client: PoolClient, owner: string, row: SessionRow): Promise<QueueItem> {
    // Stored future entries can also be downvoted. Keep history unchanged, but
    // never advance onto an excluded track.
    const alreadyServed = await client.query<QueueItem>(`SELECT q.position,q.media_item_id AS "mediaItemId",${this.queueTitle()} AS title,q.artist,q.album,q.duration
      FROM station_queue q LEFT JOIN media_items m ON m.id=q.media_item_id WHERE q.session_id=$1 AND q.position>$2 AND NOT EXISTS (
        SELECT 1 FROM station_feedback f WHERE f.owner_profile_id=$3 AND f.seed_key=$4 AND f.media_item_id=q.media_item_id AND f.vote='down') ORDER BY q.position LIMIT 1`, [row.id, row.currentPosition,owner,row.seedKey]);
    if (alreadyServed.rows[0]) {
      await client.query('UPDATE station_sessions SET current_position=$1 WHERE id=$2 AND owner_profile_id=$3', [alreadyServed.rows[0].position, row.id, owner]);
      return alreadyServed.rows[0];
    }
    const last=await client.query<{position:number}>("SELECT COALESCE(MAX(position),-1)::int AS position FROM station_queue WHERE session_id=$1",[row.id]);
    const nextPosition=last.rows[0]!.position+1;
    return this.append(client, owner, row, nextPosition);
  }

  async setPosition(owner: string, id: string, position: number, expectedPosition:number, bounded = false): Promise<StationSession> {
    return this.transaction(owner, async client => {
      const row = await this.active(client, owner, id);
      if(row.currentPosition!==expectedPosition)throw new MusicError(409,'Station position changed');
      const served = await client.query<{excluded:boolean}>(`SELECT EXISTS
        (SELECT 1 FROM station_feedback f WHERE f.owner_profile_id=$3 AND f.seed_key=$4 AND f.media_item_id=q.media_item_id AND f.vote='down') AS excluded
        FROM station_queue q WHERE session_id=$1 AND position=$2`, [id, position,owner,row.seedKey]);
      if (!served.rowCount) throw new MusicError(400, 'Station queue position is unavailable');
      if(served.rows[0]!.excluded)throw new MusicError(409,'This song has a thumbs-down for this station');
      await client.query('UPDATE station_sessions SET current_position=$1 WHERE id=$2 AND owner_profile_id=$3', [position, id, owner]);
      return this.session(client, { ...row, currentPosition: position }, owner, bounded);
    });
  }

  async downvotes(owner:string,id:string,after?:string):Promise<{items:Array<{mediaItemId:string;title:string;availability:string}>;nextCursor:string|null}>{
    return this.transaction(owner,async client=>{
      const row=await this.active(client,owner,id);
      const result=await client.query<{mediaItemId:string;title:string;availability:string}>(`SELECT f.media_item_id AS "mediaItemId",m.effective_music_title AS title,m.availability FROM station_feedback f JOIN media_items m ON m.id=f.media_item_id
        WHERE f.owner_profile_id=$1 AND f.seed_key=$2 AND f.vote='down' AND ($3::uuid IS NULL OR f.media_item_id>$3::uuid) ORDER BY f.media_item_id LIMIT 26`,[owner,row.seedKey,after??null]);
      const items=result.rows.slice(0,25);return {items,nextCursor:result.rows.length>25?items.at(-1)!.mediaItemId:null};
    });
  }
  async removeDownvote(owner:string,id:string,trackId:string):Promise<{removed:boolean}>{
    return this.transaction(owner,async client=>{
      const row=await this.active(client,owner,id);
      const result=await client.query("DELETE FROM station_feedback WHERE owner_profile_id=$1 AND seed_key=$2 AND media_item_id=$3 AND vote='down'",[owner,row.seedKey,trackId]);
      return {removed:!!result.rowCount};
    });
  }

  async saveMix(owner: string, id: string, name: string, receiptOnly: true): Promise<{ id: string }>;
  async saveMix(owner: string, id: string, name: string, receiptOnly?: false): Promise<Playlist>;
  async saveMix(owner: string, id: string, name: string, receiptOnly = false): Promise<Playlist | { id: string }> {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > 200) throw new MusicError(400, 'Expected a playlist name');
    return this.transaction(owner, async client => {
      const row = await this.active(client, owner, id);
      const playlistId = randomUUID();
      await client.query(`INSERT INTO playlists(id,owner_profile_id,name,station_provenance)
        VALUES($1,$2,$3,$4)`, [playlistId, owner, cleanName, JSON.stringify({ seedKey: row.seedKey, sessionId: row.id })]);
      await client.query(`INSERT INTO playlist_items(id,playlist_id,media_item_id,position)
        SELECT gen_random_uuid(),$1,media_item_id,position FROM station_queue WHERE session_id=$2`, [playlistId, id]);
      if (receiptOnly) return { id: playlistId };
      return new Playlists(new PlaylistRepository(this.database, client), owner).get(playlistId);
    });
  }
}
