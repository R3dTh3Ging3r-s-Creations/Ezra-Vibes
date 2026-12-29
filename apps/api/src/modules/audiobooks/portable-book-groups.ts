import type {PoolClient} from 'pg';
import {reviewScope} from './review-snapshot.js';
import {BookRepository} from './book-repository.js';
import {bookGroupingTokens} from './book-catalog.js';

// Keep global connectivity in postgres. The existing grouping and review rules
// receive complete components, never arbitrary chunks of a multi-file book.
export async function publishBookGroups(client:PoolClient,rootId:string,attempt:string,books:BookRepository,signal?:AbortSignal){
 let afterReview='00000000-0000-0000-0000-000000000000';
 for(;;){
  const reviews=(await client.query<{id:string;keys:unknown;known:boolean}>(`SELECT r.id,
   CASE WHEN octet_length(r.group_keys::text)<=65536 THEN r.group_keys END AS keys,
   EXISTS(SELECT 1 FROM audiobook_review_scope_sources x WHERE x.review_id=r.id) AS known
   FROM audiobook_group_reviews r WHERE r.root_id=$1 AND r.resolved_at IS NULL AND r.id>$2 AND
   EXISTS(SELECT 1 FROM audiobook_review_assignments a WHERE a.review_id=r.id)
   ORDER BY r.id LIMIT 64`,[rootId,afterReview])).rows;
  if(!reviews.length)break;
  if(reviews.some(row=>!row.known||reviewScope(row.keys).partial))throw Error('Partial audiobook review scope unavailable');
  afterReview=reviews.at(-1)!.id;
 }
 await client.query(`CREATE TEMP TABLE portable_book_edges(path text NOT NULL,token text NOT NULL) ON COMMIT DROP`);
 await client.query(`CREATE TEMP TABLE portable_book_pending(path text PRIMARY KEY,bytes integer NOT NULL,dirty boolean NOT NULL) ON COMMIT DROP`);
 let cursor='';
 for(;;){
  signal?.throwIfAborted();
  const page=await client.query<{path:string;media:string;work:string|null;album:string|null;bytes:number;dirty:boolean}>(`
   SELECT s.relative_path path,s.media_item_id media,m.metadata->>'workId' work,m.metadata->>'album' album,
    octet_length(m.metadata::text) bytes,(p.published=false AND p.attempt=$3) IS TRUE dirty
   FROM source_files s JOIN media_items m ON m.id=s.media_item_id LEFT JOIN portable_scan_files p
    ON p.root_id=s.root_id AND p.relative_path=s.relative_path
   WHERE s.root_id=$1 AND s.present AND s.relative_path>$2
   ORDER BY s.relative_path LIMIT 500`,[rootId,cursor,attempt]);
  if(!page.rows.length)break;
  cursor=page.rows.at(-1)!.path;
  const edges=page.rows.flatMap(row=>bookGroupingTokens({rootId,relativePath:row.path,mediaItemId:row.media,title:'',metadata:{workId:row.work,album:row.album}}).map(token=>({path:row.path,token})));
  await client.query('INSERT INTO portable_book_edges SELECT * FROM jsonb_to_recordset($1) AS e(path text,token text)',[JSON.stringify(edges)]);
  await client.query('INSERT INTO portable_book_pending SELECT * FROM jsonb_to_recordset($1) AS p(path text,bytes integer,dirty boolean)',[JSON.stringify(page.rows)]);
 }
 // An existing book can relate sources now in different folders.
 await client.query(`INSERT INTO portable_book_edges
  SELECT DISTINCT s.relative_path,'book:'||c.book_id::text FROM source_files s
  JOIN audiobook_chapter_sources c ON c.media_item_id=s.media_item_id
  WHERE s.root_id=$1 AND s.present`,[rootId]);
 await client.query('CREATE INDEX ON portable_book_edges(path); CREATE INDEX ON portable_book_edges(token); CREATE INDEX ON portable_book_pending(path) WHERE dirty; ANALYZE portable_book_edges; ANALYZE portable_book_pending');
 let paths:string[]=[],bytes=0;
 for(;;){
  signal?.throwIfAborted();
  const seed=(await client.query<{path:string}>('SELECT path FROM portable_book_pending WHERE dirty ORDER BY path LIMIT 1')).rows[0];
  if(!seed)break;
  const group=await client.query<{path:string;bytes:number}>(`
   WITH RECURSIVE connected(path) AS (
    SELECT $1::text UNION SELECT b.path FROM connected c JOIN portable_book_edges a USING(path)
      JOIN portable_book_edges b ON b.token=a.token
   ) SELECT p.path,p.bytes FROM connected c JOIN portable_book_pending p USING(path) LIMIT 2001`,[seed.path]);
  const size=group.rows.reduce((sum,row)=>sum+row.bytes,0);
  if(group.rows.length>2000||size>8*1024*1024)throw Error('Audiobook group safety limit reached');
  if(paths.length&&(paths.length+group.rows.length>250||bytes+size>8*1024*1024)){
    await books.reconcileInTransaction(rootId,client,paths);paths=[];bytes=0;
  }
  const included=group.rows.map(row=>row.path);
  paths.push(...included);bytes+=size;
  await client.query('DELETE FROM portable_book_pending WHERE path=ANY($1::text[])',[included]);
 }
 if(paths.length)await books.reconcileInTransaction(rootId,client,paths);
}
