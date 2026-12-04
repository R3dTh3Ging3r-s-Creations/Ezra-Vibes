import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { MusicError } from './playlists.js';
import { normalizeSeed, type StationSeed } from './stations.js';

export const SAVED_STATION_LIMIT = 100;
export type SavedStationOrigin = 'created' | 'favorite';
export type SavedStation = { id:string; name:string; origin:SavedStationOrigin; seed:StationSeed };
const projection='id,name,origin,seed';
const notFound=()=>new MusicError(404,'Saved station not found');

function nameField(input:unknown):string {
  if(typeof input!=='string'||input.length>512)throw new MusicError(400,'Enter a station name');
  const name=input.trim().normalize('NFC');
  if(!name||Array.from(name).length>80||/[\p{Cc}\p{Cs}]/u.test(name))throw new MusicError(400,'Enter a station name of up to 80 characters');
  return name;
}

export class SavedStations {
  constructor(private readonly database:Pool,private readonly options:{filterWrites?:boolean}={}){}
  private requireWritable(seed:StationSeed){if(seed.kind==='filter'&&this.options.filterWrites!==true)throw new MusicError(503,'Rule stations are unavailable. Your saved rules are retained.');}
  async list(owner:string):Promise<SavedStation[]> {
    // The same owner + creation/id index drives this complete bounded list.
    return (await this.database.query<SavedStation>(
      `SELECT ${projection} FROM public.saved_music_stations WHERE owner_profile_id=$1 ORDER BY created_at,id LIMIT $2`,[owner,SAVED_STATION_LIMIT])).rows;
  }

  async save(owner:string,input:{name:unknown;origin:unknown;seed:unknown}):Promise<{card:SavedStation;created:boolean}> {
    const name=nameField(input.name),origin=input.origin,{seed,seedKey}=normalizeSeed(input.seed);
    this.requireWritable(seed);
    if(origin!=='created'&&origin!=='favorite')throw new MusicError(400,'Invalid saved station origin');
    const client=await this.database.connect();
    try {
      await client.query('BEGIN');
      // Exclusive per-profile writers serialize the quota with duplicate POSTs.
      if(!(await client.query('SELECT id FROM profiles WHERE id=$1 FOR NO KEY UPDATE',[owner])).rowCount)throw notFound();
      await this.requireSeed(client,owner,seed);
      const prior=(await client.query<SavedStation>(
        `SELECT ${projection} FROM public.saved_music_stations WHERE owner_profile_id=$1 AND seed_key=$2`,[owner,seedKey])).rows[0];
      if(prior){await client.query('COMMIT');return {card:prior,created:false};}
      const quota=await client.query('SELECT 1 FROM public.saved_music_stations WHERE owner_profile_id=$1 ORDER BY created_at,id OFFSET $2 LIMIT 1',[owner,SAVED_STATION_LIMIT-1]);
      if(quota.rowCount)throw new MusicError(409,'Remove a saved station before adding another');
      const card=(await client.query<SavedStation>(`INSERT INTO public.saved_music_stations(id,owner_profile_id,seed_key,seed,name,origin)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING ${projection}`,[randomUUID(),owner,seedKey,JSON.stringify(seed),name,origin])).rows[0]!;
      await client.query('COMMIT');
      return {card,created:true};
    }catch(error){await client.query('ROLLBACK');throw error;}
    finally{client.release();}
  }

  async rename(owner:string,id:string,input:unknown):Promise<SavedStation> {
    const found=(await this.database.query<SavedStation>(`UPDATE public.saved_music_stations SET name=$3
       WHERE owner_profile_id=$1 AND id=$2 RETURNING ${projection}`,[owner,id,nameField(input)])).rows[0];
    if(!found)throw notFound();
    return found;
  }

  async edit(owner:string,id:string,input:{name:unknown;seed:unknown}):Promise<SavedStation>{
    const name=nameField(input.name),{seed,seedKey}=normalizeSeed(input.seed);
    if(seed.kind!=='filter')throw new MusicError(400,'Only rule station filters can be edited');
    this.requireWritable(seed);
    const client=await this.database.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT id FROM profiles WHERE id=$1 FOR NO KEY UPDATE',[owner]);
      const current=(await client.query<SavedStation>(`SELECT ${projection} FROM public.saved_music_stations WHERE owner_profile_id=$1 AND id=$2 FOR UPDATE`,[owner,id])).rows[0];
      if(!current)throw notFound();
      if(current.seed.kind!=='filter')throw new MusicError(400,'Only rule station filters can be edited');
      const duplicate=await client.query('SELECT 1 FROM public.saved_music_stations WHERE owner_profile_id=$1 AND seed_key=$2 AND id<>$3',[owner,seedKey,id]);
      if(duplicate.rowCount)throw new MusicError(409,'That rule is already saved');
      // Feedback belongs to immutable owner/seed identity. Do not rewrite it.
      const card=(await client.query<SavedStation>(`UPDATE public.saved_music_stations SET name=$3,seed=$4,seed_key=$5 WHERE owner_profile_id=$1 AND id=$2 RETURNING ${projection}`,[owner,id,name,JSON.stringify(seed),seedKey])).rows[0]!;
      await client.query('COMMIT');return card;
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  }

  async remove(owner:string,id:string):Promise<void> {
    // Missing and other owners' IDs are indistinguishable; retries are safe.
    await this.database.query('DELETE FROM public.saved_music_stations WHERE owner_profile_id=$1 AND id=$2',[owner,id]);
  }

  async seedForStart(owner:string,id:string):Promise<StationSeed>{
    const row=(await this.database.query<{seed:unknown}>('SELECT seed FROM public.saved_music_stations WHERE owner_profile_id=$1 AND id=$2',[owner,id])).rows[0];
    if(!row)throw notFound();
    // The existing StationService revalidates Artist/Playlist again when
    // starting under its normal playback and playlist transaction locks.
    return normalizeSeed(row.seed).seed;
  }

  private async requireSeed(client:PoolClient,owner:string,seed:StationSeed):Promise<void>{
    if(seed.kind==='playlist'){
      const found=await client.query('SELECT 1 FROM playlists WHERE id=$1 AND owner_profile_id=$2 FOR SHARE',[seed.playlistId,owner]);
      if(!found.rowCount)throw new MusicError(404,'Playlist not found');
    }
    if(seed.kind==='artist'){
      const found=await client.query('SELECT 1 FROM artists WHERE id=$1 FOR KEY SHARE',[seed.artistId]);
      if(!found.rowCount)throw new MusicError(404,'Artist not found');
    }
  }
}
