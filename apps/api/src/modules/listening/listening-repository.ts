import type { Pool, PoolClient } from 'pg';

export class ListeningError extends Error { constructor(readonly code: 'STALE' | 'UNAVAILABLE' | 'INVALID' | 'CONFLICT' | 'LIMIT') { super(code); } }
export interface ListeningSettings { enabled: boolean; generation: number; retentionDays: 90; storedEvents: number; maxEvents: 20000 }
export interface ListeningEvent { id: string; mediaId: string; listenedMs: number; generation: number }
export interface AudiobookListeningEvent { id:string;bookId:string;chapterId:string;listenedMs:number;generation:number }
type SettingsRow = { enabled: boolean; generation: string };

export class ListeningRepository {
  constructor(private readonly database: Pool) {}
  private async transaction<T>(owner: string, fn: (client: PoolClient, settings: ListeningSettings) => Promise<T>): Promise<T> {
    const client = await this.database.connect(); let connectionFailure:Error|undefined;
    const onError=(error:Error)=>{connectionFailure??=error;};client.on('error',onError);
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO listening_settings(owner_profile_id) VALUES($1) ON CONFLICT DO NOTHING', [owner]);
      const row = (await client.query<SettingsRow>('SELECT enabled,generation FROM listening_settings WHERE owner_profile_id=$1 FOR UPDATE', [owner])).rows[0]!;
      const storedEvents=(await client.query<{n:number}>('SELECT count(*)::int AS n FROM listening_events WHERE owner_profile_id=$1',[owner])).rows[0]!.n;
      const result = await fn(client, { enabled: row.enabled, generation: Number(row.generation), retentionDays: 90,storedEvents,maxEvents:20000 });
      if(connectionFailure)throw connectionFailure;
      await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK').catch(() => {connectionFailure??=new Error('Database unavailable');}); throw error; }
    finally { client.release(connectionFailure);client.off('error',onError); }
  }
  settings(owner: string): Promise<ListeningSettings> { return this.transaction(owner, async (_client, settings) => settings); }
  async setEnabled(owner: string, enabled: boolean, generation: number): Promise<ListeningSettings> {
    return this.transaction(owner, async (client, settings) => {
      if (settings.generation !== generation) throw new ListeningError('STALE');
      if (settings.enabled === enabled) return settings;
      if (settings.generation >= Number.MAX_SAFE_INTEGER) throw new ListeningError('UNAVAILABLE');
      await client.query('UPDATE listening_settings SET enabled=$2,generation=generation+1 WHERE owner_profile_id=$1', [owner, enabled]);
      return { ...settings, enabled, generation: settings.generation + 1 };
    });
  }
  async record(owner: string, event: ListeningEvent): Promise<void> {
    return this.recordEvent(owner,{...event,kind:'music'});
  }
  async recordAudiobook(owner:string,event:AudiobookListeningEvent):Promise<void>{
    return this.recordEvent(owner,{...event,kind:'audiobook'});
  }
  private async recordEvent(owner:string,event:(ListeningEvent&{kind:'music'})|(AudiobookListeningEvent&{kind:'audiobook'})):Promise<void>{
    await this.transaction(owner, async (client, settings) => {
      if (!settings.enabled || event.generation !== settings.generation) throw new ListeningError('STALE');
      const media=event.kind==='music'?event.mediaId:null,book=event.kind==='audiobook'?event.bookId:null,chapter=event.kind==='audiobook'?event.chapterId:null;
      const existing = await client.query<{ same: boolean }>('SELECT kind=$3 AND media_item_id IS NOT DISTINCT FROM $4::uuid AND book_id IS NOT DISTINCT FROM $5::uuid AND chapter_id IS NOT DISTINCT FROM $6::uuid AND generation=$7 AND listened_ms=$8 AS same FROM listening_events WHERE owner_profile_id=$1 AND event_id=$2', [owner,event.id,event.kind,media,book,chapter,event.generation,event.listenedMs]);
      if (existing.rowCount) { if (!existing.rows[0]?.same) throw new ListeningError('CONFLICT'); return; }
      if (settings.storedEvents >= settings.maxEvents) throw new ListeningError('LIMIT');
      const rate=(await client.query<{count:number;expired:boolean}>("SELECT rate_count AS count,rate_window_at<=clock_timestamp()-interval '1 minute' AS expired FROM listening_settings WHERE owner_profile_id=$1",[owner])).rows[0]!;
      if(!rate.expired&&rate.count>=120)throw new ListeningError('LIMIT');
      const target=event.kind==='music'?await client.query("SELECT id FROM media_items WHERE id=$1 AND kind='track' AND availability='ready'",[media]):await client.query(`SELECT c.id FROM audiobook_chapters c JOIN audiobook_chapter_sources s ON s.book_id=c.book_id AND s.chapter_id=c.id JOIN media_items m ON m.id=s.media_item_id
        WHERE c.book_id=$1 AND c.id=$2 AND m.availability='ready' AND EXISTS(SELECT 1 FROM source_files f WHERE f.media_item_id=m.id AND f.present) LIMIT 1`,[book,chapter]);
      if (!target.rowCount) throw new ListeningError('UNAVAILABLE');
      await client.query(`INSERT INTO listening_events(owner_profile_id,event_id,kind,media_item_id,book_id,chapter_id,generation,listened_ms)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [owner,event.id,event.kind,media,book,chapter,event.generation,event.listenedMs]);
      await client.query('UPDATE listening_settings SET rate_count=$2,rate_window_at=CASE WHEN $3 THEN clock_timestamp() ELSE rate_window_at END WHERE owner_profile_id=$1',[owner,rate.expired?1:rate.count+1,rate.expired]);
    });
  }
  async finishMusic(owner:string,eventId:string,generation:number,outcome:'completed'|'skipped'):Promise<void>{
    await this.transaction(owner,async(client,settings)=>{
      if(!settings.enabled||settings.generation!==generation)throw new ListeningError('STALE');
      const result=await client.query(`UPDATE listening_events
        SET music_completed=($4='completed'),music_skipped=($4='skipped')
        WHERE owner_profile_id=$1 AND event_id=$2 AND generation=$3 AND kind='music'
        AND (($4='completed' AND NOT music_skipped) OR ($4='skipped' AND NOT music_completed))
        AND created_at>clock_timestamp()-interval '90 days'`,[owner,eventId,generation,outcome]);
      if(!result.rowCount)throw new ListeningError('UNAVAILABLE');
    });
  }
  async clear(owner: string, eventId?: string): Promise<ListeningSettings> {
    return this.transaction(owner, async (client, settings) => {
      if (settings.generation >= Number.MAX_SAFE_INTEGER) throw new ListeningError('UNAVAILABLE');
      await client.query('DELETE FROM listening_events WHERE owner_profile_id=$1 AND ($2::uuid IS NULL OR event_id=$2)', [owner,eventId ?? null]);
      await client.query('UPDATE listening_settings SET generation=generation+1 WHERE owner_profile_id=$1', [owner]);
      const count=(await client.query<{n:number}>('SELECT count(*)::int AS n FROM listening_events WHERE owner_profile_id=$1',[owner])).rows[0]!.n;
      return { ...settings, generation: settings.generation + 1,storedEvents:count };
    });
  }
  async history(owner: string, after?: { time: string; id: string }) {
    const result = await this.database.query<{ id:string;kind:'music'|'audiobook';mediaId:string|null;bookId:string|null;chapterId:string|null;title:string;listenedMs:number;musicCompleted:boolean;musicSkipped:boolean;at:string }>(`SELECT e.event_id AS id,e.kind,e.media_item_id AS "mediaId",e.book_id AS "bookId",e.chapter_id AS "chapterId",COALESCE(m.effective_music_title,b.effective_title) AS title,e.listened_ms AS "listenedMs",e.music_completed AS "musicCompleted",e.music_skipped AS "musicSkipped",
      to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM listening_events e LEFT JOIN media_items m ON m.id=e.media_item_id LEFT JOIN audiobooks b ON b.id=e.book_id
      WHERE e.owner_profile_id=$1 AND e.created_at > clock_timestamp()-interval '90 days'
        AND ($2::timestamptz IS NULL OR (e.created_at,e.event_id)<($2::timestamptz,$3::uuid))
      ORDER BY e.created_at DESC,e.event_id DESC LIMIT 31`, [owner,after?.time ?? null,after?.id ?? null]);
    const items = result.rows.slice(0,30).map(({musicCompleted,musicSkipped,...row})=>musicCompleted?{...row,musicCompleted:true}:musicSkipped?{...row,musicSkipped:true}:row), last = items.at(-1);
    return { items, nextCursor: result.rows.length > 30 && last ? Buffer.from(JSON.stringify({ time:last.at,id:last.id })).toString('base64url') : null };
  }
  /** Called by an app-owned bounded maintenance timer. */
  async pruneExpired(): Promise<number> {
    const result = await this.database.query(`DELETE FROM listening_events WHERE (owner_profile_id,event_id) IN
      (SELECT owner_profile_id,event_id FROM listening_events WHERE created_at<=clock_timestamp()-interval '90 days' ORDER BY created_at LIMIT 5000)`);
    return result.rowCount ?? 0;
  }
}
