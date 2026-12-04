import type {PoolClient} from 'pg';
import {readRecordingYearEvidence} from '../metadata/recording-year-evidence.js';
import {baselineMood,normalizedGenres} from './moods.js';

export const stationProjectionPolicyVersion=1;
const batchSize=256;
type Generation={catalog_revision:string;last_id:string|null;complete:boolean};

/** Optional offline catalog builder, never a request-time catalog fallback.
 * Each method owns a short transaction on an idle, dedicated PoolClient. The
 * proposed schema must be explicitly installed and authorized before use.
 * A revision share lock fences catalog/evidence commits until the batch commits.
 * 256 bounds application rows, not PostgreSQL work or execution time.
 */
export class StationProjectionWriter {
 async writeBatch(client:PoolClient,generation:string,afterId:string|null):Promise<{nextId:string|null;processed:number}>{
  return transaction(client,async()=>{
   const revision=await lockRevision(client);
   // An initial cursor must start at the beginning. Existing persisted progress
   // is the only resume authority, including after a process/cluster restart.
   let progress=(await client.query<Generation>(`SELECT catalog_revision::text,last_id,complete
    FROM public.station_projection_generations WHERE generation=$1 FOR UPDATE`,[generation])).rows[0];
   if(!progress){
    if(afterId!==null)throw new Error('Station projection cursor must start at null');
    await client.query(`INSERT INTO public.station_projection_generations(generation,catalog_revision,policy_version)
     VALUES($1,$2,$3)`,[generation,revision,stationProjectionPolicyVersion]);
    progress={catalog_revision:revision,last_id:null,complete:false};
   }
   if(progress.catalog_revision!==revision)throw new Error('Station projection catalog revision changed; start a new generation');
   if(progress.last_id!==afterId)throw new Error('Station projection cursor does not match persisted progress');
   if(progress.complete)return {nextId:null,processed:0};
   const {rows}=await client.query<{id:string;metadata:unknown;content_sha256:string|null}>(`SELECT id,
    jsonb_build_object('genres',metadata->'genres') AS metadata,content_sha256 FROM public.media_items
    WHERE kind='track' AND availability='ready' AND ($1::uuid IS NULL OR id>$1)
    ORDER BY id LIMIT 256`,[afterId]);
   let eligible=0,unknown=0,ambiguous=0;
   for(const item of rows){
    const evidence=await readRecordingYearEvidence(client,item.id);
    const bound=evidence?.source.mediaId===item.id&&evidence.source.contentHash===item.content_sha256?evidence:null;
    const year=bound?.state==='verified'?bound.recordingYear:null;
    const mood=baselineMood(item.metadata);
    if(year!==null)eligible++;else if(bound?.state==='conflicting')ambiguous++;else unknown++;
    await client.query(`INSERT INTO public.station_projection_facts(generation,media_item_id,catalog_revision,policy_version,
     genres,baseline_mood,baseline_version,recording_year,recording_id,source_id,content_hash,evidence_revision,evidence_state,recording_provenance)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,[
     generation,item.id,revision,stationProjectionPolicyVersion,[...normalizedGenres(item.metadata)].sort(),mood.moodKey,mood.version,
     year,bound?.recordingId??null,bound?.source.sourceId??null,item.content_sha256,bound?.revision??null,bound?.state??'unknown',
     JSON.stringify(bound?.provenance??[])]);
   }
   const last=rows.at(-1)?.id??afterId,complete=rows.length<batchSize;
   await client.query(`UPDATE public.station_projection_generations SET last_id=$2,complete=$3,
    processed=processed+$4,eligible=eligible+$5,unknown=unknown+$6,ambiguous=ambiguous+$7 WHERE generation=$1`,
    [generation,last,complete,rows.length,eligible,unknown,ambiguous]);
   return {nextId:complete?null:last,processed:rows.length};
  });
 }

 async publish(client:PoolClient,generation:string,expectedRevision:string):Promise<boolean>{
  if(!/^[1-9][0-9]*$/.test(expectedRevision))return false;
  return transaction(client,async()=>{
   // Exclusive state lock serializes publication with invalidation and other
   // publications. A stale/incomplete attempt never replaces the prior pointer.
   const {rows}=await client.query<{catalog_revision:string}>(`SELECT catalog_revision::text
    FROM public.station_projection_state WHERE singleton FOR UPDATE`);
   if(rows[0]?.catalog_revision!==expectedRevision)return false;
   const result=await client.query(`UPDATE public.station_projection_state SET published_generation=$1 WHERE singleton
    AND EXISTS(SELECT 1 FROM public.station_projection_generations WHERE generation=$1 AND complete
     AND catalog_revision=$2 AND policy_version=$3)`,[generation,expectedRevision,stationProjectionPolicyVersion]);
   return result.rowCount===1;
  });
 }
}

async function lockRevision(client:PoolClient):Promise<string>{
 const result=await client.query<{catalog_revision:string}>(`SELECT catalog_revision::text
  FROM public.station_projection_state WHERE singleton FOR SHARE`);
 const revision=result.rows[0]?.catalog_revision;
 if(!revision)throw new Error('Station projection state unavailable');
 return revision;
}
async function transaction<T>(client:PoolClient,operation:()=>Promise<T>):Promise<T>{
 await client.query('BEGIN');
 try{const result=await operation();await client.query('COMMIT');return result;}
 catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
}
