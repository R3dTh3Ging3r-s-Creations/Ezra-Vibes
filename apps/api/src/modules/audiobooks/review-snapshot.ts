import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';

export const audiobookGroupAliasKey=(groupKey:string)=>createHash('sha256').update(groupKey).digest('hex');

export interface ReviewScope {folders:string[];files:string[];works:string[];partial:boolean}
/** Keys are always loaded from the persisted review, never from a request. */
export function reviewScope(input:unknown):ReviewScope {
 const raw=Array.isArray(input)?input:[];
 const partial=!Array.isArray(input)||raw.length>100||Buffer.byteLength(JSON.stringify(input??null),'utf8')>65536||raw.some(value=>typeof value!=='string'||value.length>4096||!['folder:','file:','work:'].some(prefix=>value.startsWith(prefix)&&value.length>prefix.length));
 const keys=raw.slice(0,100).filter((value):value is string=>typeof value==='string'&&value.length<=4096);
 const folders=keys.filter(key=>key.startsWith('folder:')).map(key=>key.slice(7)).filter(Boolean);
 const files=keys.filter(key=>key.startsWith('file:')).map(key=>key.slice(5)).filter(Boolean);
 const works=keys.filter(key=>key.startsWith('work:')).map(key=>key.slice(5)).filter(Boolean);
 // Work-ID membership may include untagged neighbors inherited by grouping.
 return {folders,files,works,partial:partial||works.length>0};
}
export const scopeWhere=`s.root_id=$1 AND (s.relative_path=ANY($2::text[]) OR EXISTS(SELECT 1 FROM UNNEST($3::text[]) AS f(path) WHERE left(s.relative_path,length(f.path)+1)=f.path||'/') OR m.metadata->>'workId'=ANY($4::text[]) OR s.media_item_id=$5::uuid)`;

const sourceFingerprint=(reviewIdParameter:'$2'|'$6')=>`encode(sha256(convert_to(
  jsonb_build_array(s.id,s.root_id,s.relative_path,s.present,s.content_hash,s.media_item_id,m.title,m.kind,m.metadata,m.availability,m.content_sha256,
   COALESCE((SELECT jsonb_agg(jsonb_build_array(cs.book_id,cs.chapter_id,cs.segment_kind,cs.sample_rate,cs.start_sample_offset,cs.end_sample_offset,c.title,c.sort_order,
    COALESCE((SELECT jsonb_agg(jsonb_build_array(a.root_id,a.group_key) ORDER BY a.root_id,a.group_key) FROM audiobook_group_aliases a WHERE a.book_id=cs.book_id),'[]'::jsonb))
    ORDER BY cs.book_id,cs.chapter_id,cs.start_sample_offset) FROM audiobook_chapter_sources cs JOIN audiobook_chapters c ON c.id=cs.chapter_id AND c.book_id=cs.book_id WHERE cs.media_item_id=s.media_item_id),'[]'::jsonb),
   COALESCE((SELECT jsonb_agg(jsonb_build_array(ra.review_id,ra.source_id,ra.media_item_id,ra.book_id) ORDER BY ra.review_id,ra.source_id) FROM audiobook_review_assignments ra WHERE ra.review_id=${reviewIdParameter} AND ra.source_id=s.id),'[]'::jsonb),
   COALESCE((SELECT jsonb_agg(jsonb_build_array(rs.review_id,rs.source_id,rs.media_item_id) ORDER BY rs.review_id,rs.source_id,rs.media_item_id) FROM audiobook_review_scope_sources rs WHERE rs.review_id=${reviewIdParameter} AND rs.source_id=s.id),'[]'::jsonb)
  )::text,'UTF8')),'hex')`;

/** Fingerprint exact persisted scope and its current ownership, chapter offsets,
 * aliases and prior manual decisions. Caller supplies a locked DB snapshot. */
export async function reviewScopeFingerprint(client:PoolClient,rootId:string,keys:unknown,mediaItemId:string|null,reviewId:string):Promise<string|null>{
 const scope=reviewScope(keys);if(scope.partial)return null;
 const result=await client.query<{digest:string}>(`SELECT encode(sha256(convert_to(COALESCE(string_agg(${sourceFingerprint('$6')},'' ORDER BY s.id),''),'UTF8')),'hex') AS digest
  FROM source_files s JOIN media_items m ON m.id=s.media_item_id WHERE ${scopeWhere}`,[rootId,scope.files,scope.folders,scope.works,mediaItemId,reviewId]);
 return result.rows[0]!.digest;
}

/** Same per-row PostgreSQL JSON and SHA-256 as the legacy fingerprint. Caller
 * supplies a globally UUID-ordered, already validated exact scope snapshot. */
export async function reviewScopeFingerprintPage(client:Pick<PoolClient,'query'>,rootId:string,reviewId:string,ids:readonly string[]):Promise<string>{
 if(ids.length<1||ids.length>256)throw new Error('Invalid fingerprint page size');
 const rows=(await client.query<{id:string;digest:string}>(`SELECT s.id,${sourceFingerprint('$2')} AS digest
 FROM source_files s JOIN media_items m ON m.id=s.media_item_id
 WHERE s.root_id=$1 AND s.id=ANY($3::uuid[]) ORDER BY s.id`,[rootId,reviewId,ids])).rows;
 if(rows.length!==ids.length||rows.some((row,index)=>row.id!==ids[index]||!/^[a-f0-9]{64}$/.test(row.digest)))
  throw new Error('Oversized fingerprint page changed');
 return rows.map(row=>row.digest).join('');
}

/** The review revision also covers arbitrary existing book targets offered by
 * the admin UI. Chapter/progress rows are not altered by an assignment. */
export async function audiobookCatalogFingerprint(client:PoolClient):Promise<string>{
 const result=await client.query<{digest:string}>(`WITH facts AS (
  SELECT 'book' AS kind,id::text AS key,jsonb_build_array(id,title,author,series,artwork_reference) AS fact FROM audiobooks
  UNION ALL SELECT 'alias',jsonb_build_array(root_id,group_key)::text,jsonb_build_array(root_id,group_key,book_id) FROM audiobook_group_aliases
  UNION ALL SELECT 'chapter',id::text,jsonb_build_array(id,book_id,title,sort_order) FROM audiobook_chapters
  UNION ALL SELECT 'source',jsonb_build_array(chapter_id,media_item_id,start_sample_offset)::text,jsonb_build_array(chapter_id,book_id,media_item_id,segment_kind,sample_rate,start_sample_offset,end_sample_offset) FROM audiobook_chapter_sources
  UNION ALL SELECT 'decision',jsonb_build_array(review_id,source_id)::text,jsonb_build_array(review_id,source_id,media_item_id,book_id) FROM audiobook_review_assignments
  UNION ALL SELECT 'scope',jsonb_build_array(review_id,source_id,media_item_id)::text,jsonb_build_array(review_id,source_id,media_item_id) FROM audiobook_review_scope_sources
 ) SELECT encode(sha256(convert_to(COALESCE(string_agg(encode(sha256(convert_to(fact::text,'UTF8')),'hex'),'' ORDER BY kind,key),''),'UTF8')),'hex') AS digest FROM facts`);
 return result.rows[0]!.digest;
}
