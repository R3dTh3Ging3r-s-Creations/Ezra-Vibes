import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient,QueryResultRow} from 'pg';
import {isCanonicalIsbn13} from './audiobook-match-identifier.js';
import type {AudiobookMatchSubject} from './audiobook-match-decision.js';
import {segmentsForBookSource} from './book-catalog.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fingerprint=/^[0-9a-f]{64}$/;
const position=/^(0|[1-9][0-9]{0,3})([.][0-9]{0,2}[1-9])?$/;
const fields=['narrator','publisher','series','seriesPosition'] as const;
export type EditionCredits=Partial<Record<typeof fields[number],string>>;
export type DisplayEditionCredits=EditionCredits&{author?:string};
export type EditionCreditsState={revision:string;credits:EditionCredits};
export class EditionCreditsError extends Error {
 constructor(readonly code:'INVALID'|'UNAVAILABLE'|'STALE'){super(code);}
}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function parseEditionCredits(value:unknown):EditionCredits {
 if(!object(value)||Object.keys(value).some(k=>!fields.some(f=>f===k)))throw new EditionCreditsError('INVALID');
 const credits:EditionCredits={};
 for(const f of fields){
  if(!Object.hasOwn(value,f))continue;
  const v=value[f];
  if(typeof v!=='string'||/[\p{Cc}\p{Cf}]/u.test(v)||Array.from(v).length>256||!v.trim())throw new EditionCreditsError('INVALID');
  credits[f]=v.trim();
 }
 if(credits.seriesPosition&&(!credits.series||!position.test(credits.seriesPosition)||credits.seriesPosition==='0'))
  throw new EditionCreditsError('INVALID');
 return credits;
}
type Queryable=Pick<Pool|PoolClient,'query'>;
type Layout={media:string;root:string;path:string;metadata:Record<string,unknown>;tagCredits:unknown;tagRecordingIds?:unknown;contentHash?:string;bound:{kind:string;start:string;end:string|null;rate:number|null}[]};
type EditionRow={epoch:string|null;digest:string|null;stored_revision:string|null;matches:boolean|null;
 review_title?:string|null;review_author?:string|null;
 narrator:string|null;publisher:string|null;series:string|null;position:string|null;eligible:boolean;layouts:Layout[]|null};
const maxChapters=256;

// Select only book-scoped rows. No accepted branch can omit a chapter, select
// among competing source bindings, or borrow a source mapped to another book.
const stateSql=`
WITH chapters AS MATERIALIZED (
 SELECT id,book_id FROM audiobook_chapters WHERE book_id=$1 ORDER BY sort_order,id LIMIT ${maxChapters+1}
), bindings AS MATERIALIZED (
 SELECT c.id,c.book_id,b.media_item_id,b.segment_kind,b.start_sample_offset,b.end_sample_offset,b.sample_rate
 FROM chapters c LEFT JOIN LATERAL (
  SELECT media_item_id,segment_kind,start_sample_offset,end_sample_offset,sample_rate FROM audiobook_chapter_sources WHERE chapter_id=c.id AND book_id=c.book_id LIMIT 2
 ) b ON true
), media AS MATERIALIZED (
 SELECT DISTINCT media_item_id FROM bindings WHERE media_item_id IS NOT NULL
), source_authority AS MATERIALIZED (
 SELECT i.media_item_id,m.kind,m.availability,m.content_sha256,s.content_hash,s.root_id,s.relative_path,m.metadata,
   CASE WHEN jsonb_typeof(t.metadata->'audiobookCreditsV1')='object'
       AND octet_length((t.metadata->'audiobookCreditsV1')::text)<=8192
       THEN t.metadata->'audiobookCreditsV1' END AS tag_credits,
   CASE WHEN $4::boolean AND jsonb_typeof(t.metadata->'audiobookRecordingIdsV1')='object'
       AND octet_length((t.metadata->'audiobookRecordingIdsV1')::text)<=256
       THEN t.metadata->'audiobookRecordingIdsV1' END AS tag_recording_ids
 FROM media i LEFT JOIN media_items m ON m.id=i.media_item_id
 LEFT JOIN LATERAL (
  SELECT f.id,f.content_hash,f.root_id,f.relative_path FROM source_files f WHERE f.media_item_id=i.media_item_id AND f.present LIMIT 2
 ) s ON true
 LEFT JOIN source_metadata_snapshots t ON $3::boolean AND t.source_file_id=s.id
   AND t.content_hash=s.content_hash AND t.kind='audiobook' AND NOT t.metadata_truncated
), eligible AS (
 SELECT (SELECT count(*) FROM chapters) BETWEEN 1 AND ${maxChapters}
 AND NOT EXISTS (SELECT 1 FROM bindings GROUP BY id HAVING count(*)<>1 OR count(media_item_id)<>1)
 AND NOT EXISTS (SELECT 1 FROM source_authority GROUP BY media_item_id HAVING count(*)<>1)
 AND NOT EXISTS (
  SELECT 1 FROM source_authority s WHERE s.kind IS DISTINCT FROM 'audiobook' OR s.availability IS DISTINCT FROM 'ready'
   OR s.content_sha256 IS NULL OR s.content_hash IS DISTINCT FROM s.content_sha256
   OR s.root_id IS NULL OR NOT(s.root_id=ANY($2::text[]))
   OR jsonb_typeof(s.metadata) IS DISTINCT FROM 'object'
   OR (s.metadata ? 'chapterMarkersTruncated' AND s.metadata->'chapterMarkersTruncated' IS DISTINCT FROM 'false'::jsonb)
   OR (s.metadata ? 'chapters' AND CASE WHEN jsonb_typeof(s.metadata->'chapters')='array'
      THEN jsonb_array_length(s.metadata->'chapters') > ${maxChapters} OR octet_length((s.metadata->'chapters')::text)>65536
      ELSE true END)
   OR EXISTS (SELECT 1 FROM audiobook_chapter_sources foreign_scope WHERE foreign_scope.media_item_id=s.media_item_id AND foreign_scope.book_id<>$1)
 ) AS eligible
)
SELECT e.epoch::text AS epoch,e.facts_digest AS digest,r.revision::text AS stored_revision,
 r.target_epoch=e.epoch AND r.edition_digest=e.facts_digest AS matches,
 r.narrator,r.publisher,r.series,r.series_position AS position,eligible.eligible,
 CASE WHEN $4::boolean AND octet_length(b.effective_title)<=1024 THEN b.effective_title END AS review_title,
 CASE WHEN $4::boolean THEN (SELECT m.value FROM manual_metadata_overrides m
  WHERE m.kind='book' AND m.field='author' AND m.book_id=b.id AND m.provider_candidate_id IS NULL
   AND m.value=b.effective_author AND octet_length(m.value)<=1024) END AS review_author,
 CASE WHEN eligible.eligible THEN (
  SELECT jsonb_agg(jsonb_build_object('media',s.media_item_id,'root',s.root_id,'path',s.relative_path,
   'metadata',jsonb_strip_nulls(jsonb_build_object('chapters',s.metadata->'chapters','duration',s.metadata->'duration',
    'sampleRate',s.metadata->'sampleRate','chapterMarkersTruncated',s.metadata->'chapterMarkersTruncated')),
   'tagCredits',s.tag_credits,'tagRecordingIds',s.tag_recording_ids,'contentHash',CASE WHEN $4::boolean THEN s.content_hash END,
   'bound',(SELECT jsonb_agg(jsonb_build_object('kind',x.segment_kind,'start',x.start_sample_offset::text,
    'end',x.end_sample_offset::text,'rate',x.sample_rate) ORDER BY x.start_sample_offset)
    FROM bindings x WHERE x.media_item_id=s.media_item_id))) FROM source_authority s
 ) END AS layouts
FROM audiobooks b CROSS JOIN eligible
LEFT JOIN artwork_target_epochs e ON e.kind='audiobook' AND e.item_id=b.id
LEFT JOIN audiobook_edition_credits r ON r.book_id=b.id
WHERE b.id=$1`;

function verified(row:EditionRow|undefined):row is EditionRow&{layouts:Layout[]} {
 return !!row?.eligible&&!!row.layouts?.length&&row.layouts.every(({media,root,path,metadata,bound})=>{
  const expected=segmentsForBookSource({mediaItemId:media,rootId:root,relativePath:path,title:'',metadata});
  return !!expected&&expected.length===bound.length&&expected.every((s,i)=>{
   const b=bound[i]!;
   return s.kind===b.kind&&String(s.start)===b.start&&(s.end===null?null:String(s.end))===b.end&&s.sampleRate===b.rate;
  });
 });
}
function state(id:string,row:EditionRow):EditionCreditsState {
 const revision=createHash('sha256').update(JSON.stringify(['audiobook-edition-credits-v1',id,row.epoch,row.digest,row.stored_revision])).digest('hex');
 const credits:EditionCredits={};
 if(row.matches){
  if(row.narrator!==null)credits.narrator=row.narrator;
  if(row.publisher!==null)credits.publisher=row.publisher;
  if(row.series!==null)credits.series=row.series;
  if(row.series!==null&&row.position!==null)credits.seriesPosition=row.position;
 }
 return {revision,credits};
}
const displayFields=['author',...fields] as const;
function unanimousTags(layouts:readonly Layout[]):DisplayEditionCredits {
 const tags=layouts.map(x=>object(x.tagCredits)?x.tagCredits:{});
 const result:DisplayEditionCredits={};
 for(const key of displayFields){
  const first=tags[0]?.[key];
  if(typeof first!=='string'||!first||first.trim()!==first||/[\p{Cc}\p{Cf}]/u.test(first)||Array.from(first).length>256||!tags.every(x=>x[key]===first))continue;
  result[key]=first;
 }
 if(!result.series||!result.seriesPosition||!position.test(result.seriesPosition)||result.seriesPosition==='0')
  delete result.seriesPosition;
 return result;
}
export class AudiobookEditionCredits {
 private readonly roots:readonly string[];
 constructor(private readonly db:Pool,roots:readonly string[]){
  this.roots=[...new Set(roots)];
  if(this.roots.length<1||this.roots.length>32)throw new EditionCreditsError('UNAVAILABLE');
 }
 private async read(db:Queryable,id:string,includeEmbedded=false,includeRecordingIds=false){
  return (await db.query<EditionRow&QueryResultRow>(stateSql,[id,this.roots,includeEmbedded,includeRecordingIds])).rows[0];
 }
 /** Match only based on current, hash-verified source snapshots with
  * unanimous IDs across all source files. Private paths never leave here. */
 async matchSubject(id:string):Promise<AudiobookMatchSubject>{
  if(!uuid.test(id))throw new EditionCreditsError('UNAVAILABLE');
  const row=await this.read(this.db,id,true,true);
  if(!verified(row))throw new EditionCreditsError('UNAVAILABLE');
  const ids=row.layouts.map(layout=>object(layout.tagRecordingIds)?layout.tagRecordingIds:{});
  const asin=ids[0]?.asin,isbn=ids[0]?.isbn13;
  const identifiers:AudiobookMatchSubject['identifiers']={};
  // A disputed field cannot be ignored in favor of another matching ID.
  const dispute=ids.some(v=>v.asin!==asin||v.isbn13!==isbn);
  const invalid=(asin!==undefined&&(typeof asin!=='string'||!/^[A-Z0-9]{10}$/.test(asin)||asin==='0000000000'))||
   (isbn!==undefined&&(typeof isbn!=='string'||!isCanonicalIsbn13(isbn)));
  if(dispute||invalid)throw new EditionCreditsError('UNAVAILABLE');
  if(typeof asin==='string')identifiers.asin=asin;
  if(typeof isbn==='string')identifiers.audiobookIsbn13=isbn;
  const agreed=unanimousTags(row.layouts);
  const narrator=state(id,row).credits.narrator??agreed.narrator;
  const reviewAuthor=row.review_author?.trim()||agreed.author;
  const reviewTitleAuthor=row.review_title?.trim()&&reviewAuthor?{title:row.review_title.trim(),author:reviewAuthor}:undefined;
  const sorted=row.layouts.map(v=>[v.media,v.root,v.path,v.contentHash,v.bound]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
  const catalogRevision=createHash('sha256').update(JSON.stringify(['match-subject-v1',id,row.epoch,row.digest,
   row.stored_revision,sorted,identifiers,narrator,reviewTitleAuthor])).digest('hex');
  return {catalogRevision,identifiers,...(reviewTitleAuthor?{reviewTitleAuthor}:{}),...(narrator?{metadata:{narrator}}:{})};
 }
 async visible(id:string):Promise<DisplayEditionCredits|undefined>{
  const row=await this.read(this.db,id,true);
  if(!verified(row))return;
  const automatic=unanimousTags(row.layouts);
  const manual=state(id,row).credits;
  if(manual.series&&manual.series!==automatic.series)delete automatic.seriesPosition;
  const credits={...automatic,...manual};
  return Object.keys(credits).length?credits:undefined;
 }
 private async transaction<T>(work:(c:PoolClient)=>Promise<T>):Promise<T>{
  const c=await this.db.connect();
  let discard=false;
  try{
   await c.query('BEGIN');
   await c.query("SET LOCAL statement_timeout='1500ms'; SET LOCAL lock_timeout='500ms'");
   await c.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   const result=await work(c);await c.query('COMMIT');return result;
  }catch(error){
   try{await c.query('ROLLBACK');}catch{discard=true;}
   if((error as {code?:string}).code==='55P03')throw new EditionCreditsError('STALE');
   throw error;
  }finally{c.release(discard);}
 }
 // Reading the editor DOES NOT enroll or mutate. Token for an unenrolled
 // target binds exact current facts; first PUT obtains enrollment custody.
 private async withUnenrolledDigest(c:PoolClient,id:string,row:EditionRow):Promise<EditionRow>{
  if(row.epoch!==null)return row;
  const digest=(await c.query<{digest:string}>("SELECT artwork_catalog_target_digest('audiobook',$1) AS digest",[id])).rows[0]?.digest;
  if(!digest||!fingerprint.test(digest))throw new EditionCreditsError('UNAVAILABLE');
  return {...row,digest};
 }
 private async snapshot(c:PoolClient,id:string){
  const row=await this.read(c,id);
  if(!verified(row))throw new EditionCreditsError('UNAVAILABLE');
  return this.withUnenrolledDigest(c,id,row);
 }
 async get(id:string){
  if(!uuid.test(id))throw new EditionCreditsError('UNAVAILABLE');
  return this.transaction(async c=>state(id,await this.snapshot(c,id)));
 }
 async replace(id:string,actor:string,revision:string,value:unknown):Promise<EditionCreditsState>{
  if(!uuid.test(id))throw new EditionCreditsError('UNAVAILABLE');
  if(!uuid.test(actor)||!fingerprint.test(revision))throw new EditionCreditsError('INVALID');
  const credits=parseEditionCredits(value);
  return this.transaction(async c=>{
   const actorRow=await c.query("SELECT 1 FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);
   if(!actorRow.rowCount)throw new EditionCreditsError('STALE');
   // Initial enrollment is conservative even for paths outside the advisory
   // lock; enforce the same ordering/fence as migration 043's first candidate.
   const first=await this.read(c,id);
   if(!verified(first))throw new EditionCreditsError('STALE');
   if(first.epoch===null)await c.query(`LOCK TABLE media_items,source_files,audiobooks,audiobook_chapters,
     audiobook_chapter_sources,audiobook_group_aliases IN SHARE MODE NOWAIT`);
   let current;
   try{current=await this.snapshot(c,id);}
   catch(error){if(error instanceof EditionCreditsError)throw new EditionCreditsError('STALE');throw error;}
   if(state(id,current).revision!==revision)throw new EditionCreditsError('STALE');
   if(current.epoch===null){
    await c.query(`INSERT INTO artwork_target_epochs(kind,item_id,epoch,facts_digest)
     VALUES('audiobook',$1,0,$2) ON CONFLICT(kind,item_id) DO NOTHING`,[id,current.digest]);
    current={...current,epoch:'0'};
   }
   // Lock the enrolled epoch until our credits commit. If another writer
   // moved it after the snapshot, the save must not cross that boundary.
   const pinned=(await c.query<{epoch:string;digest:string}>(
    "SELECT epoch::text AS epoch,facts_digest AS digest FROM artwork_target_epochs WHERE kind='audiobook' AND item_id=$1 FOR SHARE",[id])).rows[0];
   if(!pinned||pinned.epoch!==current.epoch||pinned.digest!==current.digest)throw new EditionCreditsError('STALE');
   const rowVersion=randomUUID();
   const params=[id,pinned.epoch,pinned.digest,rowVersion,actor,credits.narrator??null,credits.publisher??null,credits.series??null,credits.seriesPosition??null];
   await c.query(`INSERT INTO audiobook_edition_credits(book_id,target_epoch,edition_digest,revision,actor_profile_id,narrator,publisher,series,series_position)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(book_id) DO UPDATE SET
      target_epoch=excluded.target_epoch,edition_digest=excluded.edition_digest,revision=excluded.revision,
      actor_profile_id=excluded.actor_profile_id,updated_at=now(),narrator=excluded.narrator,
      publisher=excluded.publisher,series=excluded.series,series_position=excluded.series_position`,params);
   return {revision:state(id,{...current,stored_revision:rowVersion}).revision,credits};
  });
 }
}
