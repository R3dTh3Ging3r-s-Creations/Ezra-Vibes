import type { Pool } from 'pg';

export const savedStationsCapability=Object.freeze({
  version:1,seedKinds:Object.freeze(['artist','playlist','mood'] as const),
} as const);
export type SavedStationsCapability=typeof savedStationsCapability;

export function savedStationsEnabled(environment:NodeJS.ProcessEnv):boolean{
  const configured=environment.MEDIA_SAVED_STATIONS_ENABLED;
  if(configured!==undefined&&configured!=='true'&&configured!=='false')throw Error('Invalid saved stations setting');
  return configured==='true';
}

/** Disabled startup never queries this table. A selected install gets no
 * signed descriptor until the actual API principal can use the additive store. */
export async function assertSavedStationsReady(database:Pool):Promise<void>{
  const client=await database.connect();
  try{
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout='1000ms'");
    await client.query("SET LOCAL lock_timeout='250ms'");
    await client.query('SELECT id,owner_profile_id,seed_key,seed,name,origin,created_at FROM public.saved_music_stations LIMIT 0');
    const {rows}=await client.query<{ready:boolean}>(`
      SELECT pg_catalog.has_table_privilege('public.saved_music_stations','INSERT')
        AND pg_catalog.has_table_privilege('public.saved_music_stations','DELETE')
        AND pg_catalog.has_column_privilege('public.saved_music_stations','name','UPDATE')
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_index i
          WHERE i.indexrelid=pg_catalog.to_regclass('public.saved_music_stations_owner_order_idx')
          AND i.indrelid='public.saved_music_stations'::regclass AND i.indisvalid AND i.indisready AND i.indislive)
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
          WHERE c.conrelid='public.saved_music_stations'::regclass AND c.contype='u' AND c.convalidated
          AND pg_catalog.pg_get_constraintdef(c.oid)='UNIQUE (owner_profile_id, seed_key)') AS ready`);
    if(rows[0]?.ready!==true)throw Error('Saved stations are unavailable');
    await client.query('COMMIT');
  }catch{
    await client.query('ROLLBACK').catch(()=>{});
    throw Error('Saved stations are unavailable');
  }finally{client.release();}
}

/** Contract-4 readiness is separate from the legacy signed descriptor. Invoke
 * only from trusted guarded composition before exposing rule routes/writes. */
export async function assertStationFiltersReady(database:Pool):Promise<void>{
 const client=await database.connect();
 try{
  await client.query('BEGIN READ ONLY');
  await client.query("SET LOCAL statement_timeout='1000ms'");
  await client.query("SET LOCAL lock_timeout='250ms'");
  await client.query('SELECT generation,recording_year,genres FROM public.station_projection_current LIMIT 0');
  const result=await client.query<{ready:boolean}>(`SELECT
   pg_catalog.has_column_privilege('public.saved_music_stations','seed','UPDATE')
   AND pg_catalog.has_column_privilege('public.saved_music_stations','seed_key','UPDATE')
   AND EXISTS(SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid='public.saved_music_stations'::regclass
    AND conname='station_filter_seed_contract' AND convalidated)
   AND EXISTS(SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid='public.saved_music_stations'::regclass
    AND conname='saved_music_stations_seed_check' AND convalidated AND pg_catalog.pg_get_constraintdef(oid) LIKE '%8192%')
   AND EXISTS(SELECT 1 FROM public.station_projection_state s JOIN public.station_projection_generations g
    ON g.generation=s.published_generation AND g.complete AND g.catalog_revision=s.catalog_revision AND g.policy_version=1
    WHERE s.singleton) AS ready`);
  if(result.rows[0]?.ready!==true)throw Error('Rule stations are unavailable');
  await client.query('COMMIT');
 }catch{await client.query('ROLLBACK').catch(()=>{});throw Error('Rule stations are unavailable');}finally{client.release();}
}
