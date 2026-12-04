import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';

// Internal persistence primitive: callers must derive the actor from an
// authenticated administrator and validate privileges before invoking writes.
// Correction writes update the display projection, never the source tags.
export type MetadataTarget={kind:'music_track';mediaItemId:string}|{kind:'book';bookId:string}|{kind:'chapter';bookId:string;chapterId:string};
type Field='title'|'author';
type BookFieldTarget=Exclude<MetadataTarget,{kind:'music_track'}>;
type FieldInspection={
 value:string|null;
 // Retained for older clients: both applied provider titles and manual
 // corrections are overrides, and both can restore the current source.
 source:'original'|'manual';
 originalValue:string|null;
 provenance:{kind:'original'|'manual'}|{kind:'provider';candidateId:string};
};
export class MetadataOverrideError extends Error {constructor(readonly code:'INVALID'|'TARGET_UNAVAILABLE'|'ACTOR_UNAVAILABLE'|'STALE_REVISION'){super(code);}}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validate(target:MetadataTarget,field:Field){
 if(!target||typeof target!=='object'||!['title','author'].includes(field))throw new MetadataOverrideError('INVALID');
 if(target.kind==='music_track'&&uuid.test(target.mediaItemId)&&field==='title')return;
 if(target.kind==='book'&&uuid.test(target.bookId))return;
 if(target.kind==='chapter'&&uuid.test(target.bookId)&&uuid.test(target.chapterId)&&field==='title')return;
 throw new MetadataOverrideError('INVALID');
}
function clause(target:MetadataTarget):{where:string;values:string[];targetId:string}{
 if(target.kind==='music_track')return {where:"kind='music_track' AND media_item_id=$1",values:[target.mediaItemId],targetId:target.mediaItemId};
 if(target.kind==='book')return {where:"kind='book' AND book_id=$1",values:[target.bookId],targetId:target.bookId};
 return {where:"kind='chapter' AND book_id=$1 AND chapter_id=$2",values:[target.bookId,target.chapterId],targetId:target.chapterId};
}
export class MetadataOverrides {
 constructor(private readonly db:Pool){}
 private async transaction<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.db.connect();let connectionError:Error|undefined;
  const onError=(error:Error)=>{connectionError??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const result=await work(client);if(connectionError)throw connectionError;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{connectionError??=new Error('Database unavailable');});throw error;}
  finally{client.release(connectionError);client.off('error',onError);}
 }
 private async original(client:Pool|PoolClient,target:MetadataTarget,field:Field,lock=false):Promise<string|null>{
  const suffix=lock?' FOR UPDATE':'';
  const query=target.kind==='music_track'?{sql:`SELECT title AS value FROM media_items WHERE id=$1 AND kind='track'${suffix}`,values:[target.mediaItemId]}
   :target.kind==='book'?{sql:`SELECT ${field==='title'?'title':'author'} AS value FROM audiobooks WHERE id=$1${suffix}`,values:[target.bookId]}
   :{sql:`SELECT title AS value FROM audiobook_chapters WHERE book_id=$1 AND id=$2${suffix}`,values:[target.bookId,target.chapterId]};
  const result=await client.query<{value:string|null}>(query.sql,query.values);
  if(!result.rows[0])throw new MetadataOverrideError('TARGET_UNAVAILABLE');
  return result.rows[0].value;
 }
 async effective(target:MetadataTarget,field:Field):Promise<FieldInspection>{
  validate(target,field);
  // One transaction and target lock keep clear/set from interleaving with this
  // read; source rescans may update original values under their own row lock.
  return this.transaction(async client=>{const original=await this.original(client,target,field,true);const c=clause(target);
   const {rows:[current]}=await client.query<{value:string;provider_candidate_id:string|null}>(
    `SELECT value,provider_candidate_id FROM manual_metadata_overrides WHERE ${c.where} AND field=$${c.values.length+1}`,[...c.values,field]);
   if(!current)return {value:original,source:'original',originalValue:original,provenance:{kind:'original'}};
   return {value:current.value,source:'manual',originalValue:original,
    provenance:current.provider_candidate_id?{kind:'provider',candidateId:current.provider_candidate_id}:{kind:'manual'}};
  });
 }
 /** Inactive bounded revision contract for existing audiobook fields only. */
 async inspectBookField(target:BookFieldTarget,field:Field){
  validate(target,field);
  return this.transaction(async client=>{
   await client.query("SET LOCAL lock_timeout='750ms'");
   await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   return this.bookFieldSnapshot(client,target,field);
  });
 }
 private async bookFieldSnapshot(client:PoolClient,target:BookFieldTarget,field:Field){
  if(target.kind!=='book'&&target.kind!=='chapter')throw new MetadataOverrideError('INVALID');
  const original=await this.original(client,target,field,true);
  const c=clause(target);
  const current=(await client.query<{value:string;version:string}>(
   'SELECT value,xmin::text AS version FROM manual_metadata_overrides WHERE '+c.where+' AND field=$'+(c.values.length+1),[...c.values,field])).rows[0];
  const book=(await client.query<{version:string}>('SELECT xmin::text AS version FROM audiobooks WHERE id=$1',[target.bookId])).rows[0];
  if(!book)throw new MetadataOverrideError('TARGET_UNAVAILABLE');
  const scope=target.kind==='chapter'
   ? (await client.query(`SELECT ch.xmin::text AS version, binding.media_id,binding.hash,binding.availability,binding.segment_kind,binding.sample_rate,binding.start_sample_offset,binding.end_sample_offset
      FROM audiobook_chapters ch LEFT JOIN LATERAL (
       SELECT m.id AS media_id,m.content_sha256 AS hash,m.availability,s.segment_kind,s.sample_rate,s.start_sample_offset,s.end_sample_offset
        FROM audiobook_chapter_sources s JOIN media_items m ON m.id=s.media_item_id
        WHERE s.chapter_id=ch.id AND s.book_id=ch.book_id ORDER BY m.id LIMIT 17) binding ON true
      WHERE ch.book_id=$1 AND ch.id=$2`,[target.bookId,target.chapterId])).rows
   : null;
  if(scope&&scope.length>16)throw new MetadataOverrideError('TARGET_UNAVAILABLE');
  const identity=target.kind==='book'?[target.bookId]:[target.bookId,target.chapterId];
  const revision=createHash('sha256').update(JSON.stringify([target.kind,identity,field,original,current,book.version,scope])).digest('hex');
  return {originalValue:original,value:current?.value??original,provenance:{kind:current?'manual' as const:'original' as const},revision};
 }
 async changeBookField(actor:string,target:BookFieldTarget,field:Field,revision:string,value:string|null){
  validate(target,field);
  if(typeof actor!=='string'||!uuid.test(actor)||typeof revision!=='string'||!/^[0-9a-f]{64}$/.test(revision)||
   (value!==null&&(typeof value!=='string'||(field==='title'&&!value.trim())||
     Array.from(value).length>1024||/[\u0000-\u001f\u007f]/.test(value))))throw new MetadataOverrideError('INVALID');
  await this.transaction(async client=>{
   await client.query("SET LOCAL lock_timeout='750ms'");
   await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   const snapshot=await this.bookFieldSnapshot(client,target,field);
   const actorRow=await client.query("SELECT 1 FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);
   if(!actorRow.rowCount)throw new MetadataOverrideError('ACTOR_UNAVAILABLE');
   if(snapshot.revision!==revision)throw new MetadataOverrideError('STALE_REVISION');
   if(value===null&&snapshot.provenance.kind==='original')return;
   await this.storeChange(client,actor,target,field,value);
  });
 }
 async set(actor:string,target:MetadataTarget,field:Field,value:string):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof value!=='string'||(field==='title'&&!value.trim())||Array.from(value).length>1024||/[\u0000-\u001f\u007f]/.test(value))throw new MetadataOverrideError('INVALID');
  await this.change(actor,target,field,value);
 }
 async clear(actor:string,target:MetadataTarget,field:Field):Promise<void>{
  if(typeof actor!=='string'||!uuid.test(actor))throw new MetadataOverrideError('INVALID');
  await this.change(actor,target,field,null);
 }
 private async change(actor:string,target:MetadataTarget,field:Field,value:string|null):Promise<void>{
  validate(target,field);
  await this.transaction(async client=>{
   await this.original(client,target,field,true);
   const profile=await client.query('SELECT 1 FROM profiles WHERE id=$1',[actor]);if(!profile.rowCount)throw new MetadataOverrideError('ACTOR_UNAVAILABLE');
   await this.storeChange(client,actor,target,field,value);
  });
 }
 private async storeChange(client:PoolClient,actor:string,target:MetadataTarget,field:Field,value:string|null){
   const c=clause(target);
   await client.query(`DELETE FROM manual_metadata_overrides WHERE ${c.where} AND field=$${c.values.length+1}`,[...c.values,field]);
   if(value!==null)await client.query(`INSERT INTO manual_metadata_overrides(kind,media_item_id,book_id,chapter_id,field,value,actor_profile_id)
     VALUES($1,$2,$3,$4,$5,$6,$7)`,[target.kind,target.kind==='music_track'?target.mediaItemId:null,target.kind==='music_track'?null:target.bookId,target.kind==='chapter'?target.chapterId:null,field,value,actor]);
   if(target.kind==='music_track')await client.query('UPDATE media_items SET effective_music_title=COALESCE($2,title) WHERE id=$1',[target.mediaItemId,value]);
   if(target.kind==='book')await client.query(field==='title'?'UPDATE audiobooks SET effective_title=COALESCE($2,title) WHERE id=$1':'UPDATE audiobooks SET effective_author=COALESCE($2,author) WHERE id=$1',[target.bookId,value]);
   if(target.kind==='chapter')await client.query('UPDATE audiobook_chapters SET effective_title=COALESCE($3,title) WHERE book_id=$1 AND id=$2',[target.bookId,target.chapterId,value]);
   await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5,$6)",
    [randomUUID(),actor,value===null?'metadata.clear':'metadata.set',target.kind,c.targetId,JSON.stringify({field,...(target.kind==='chapter'?{bookId:target.bookId}:{})})]);
 }
}
