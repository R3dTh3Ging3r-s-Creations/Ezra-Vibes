import type {Pool,PoolClient} from 'pg';

import {playableSourceExtensionSql} from './book-playability.js';

export type ShelfOptions={q:string;sort:'title'|'author';category:'fiction'|'nonfiction'|null;genre:string|null;cursor:string|null;limit:number};
type Position={author:string;title:string;id:string};
const uuid=/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const invalidShelf=()=>new Error('INVALID_BOOKSHELF_INPUT');
function decodeCursor(o:ShelfOptions):Position|null{
 if(!o.cursor)return null;
 try{
  const input=Buffer.from(o.cursor,'base64url');
  if(input.toString('base64url')!==o.cursor)throw Error();
  const p=JSON.parse(input.toString());
  if(!p||p.version!==1||JSON.stringify(p.context)!==JSON.stringify([o.q,o.sort,o.category,o.genre])||
   typeof p.author!=='string'||p.author.length>256||typeof p.title!=='string'||p.title.length>256||
   [p.author,p.title].some(key=>key.includes('\0'))||typeof p.id!=='string'||!uuid.test(p.id))throw Error();
  return {author:p.author,title:p.title,id:p.id};
 }catch{throw invalidShelf();}
}
const encodeCursor=(o:ShelfOptions,p:Position)=>Buffer.from(JSON.stringify({version:1,context:[o.q,o.sort,o.category,o.genre],...p})).toString('base64url');

// Catalog tags, never filename/title guesses. Union current-byte, present,
// configured source snapshots; conflicting explicit categories stay unknown.
// All catalog candidates retain an unclassified record when no tag is usable.
// Resolve hosted corrections inside the existing snapshot, before searching,
// ordering, calculating facets or advancing a cursor.
type ShelfEdit={id:string; title:string; author:string|null; series:string|null; position:string|null; narrator:string|null; edition:string|null};
const reviewed=(bind:string)=>`reviewed AS MATERIALIZED (
 SELECT b.id,coalesce(r.title,b.effective_title) AS effective_title,
   CASE WHEN r.id IS NULL THEN b.effective_author ELSE r.author END AS effective_author,
   r.series,r.part,r.narrator,r.edition,b.effective_title AS original_title
 FROM audiobooks b LEFT JOIN jsonb_to_recordset(${bind}::jsonb)
   AS r(id uuid,title text,author text,series text,part text,narrator text,edition text) ON r.id=b.id
)`;
const verifiedCatalog=(bind:string)=>`
 ${reviewed(bind)},
 present_chapter_files AS MATERIALIZED (
   SELECT cs.book_id,f.id,f.content_hash,m.content_sha256,
     ${playableSourceExtensionSql('f.relative_path')} AS playable
   FROM audiobook_chapter_sources cs
   JOIN media_items m ON m.id=cs.media_item_id AND m.kind='audiobook' AND m.availability='ready'
   JOIN source_files f ON f.media_item_id=m.id AND f.present AND f.root_id=ANY($1::text[])
 ), candidate AS MATERIALIZED (
   SELECT b.id,b.effective_title AS title,b.effective_author AS author,b.series,b.part,b.narrator,b.edition,
      CASE WHEN starts_with($3,'series:') THEN
        coalesce(lpad((b.part::numeric*1000)::integer::text,8,'0'),'99999999')||left(lower(b.effective_title),120)
        ELSE left(lower(b.effective_title),128) END AS title_key,
      CASE WHEN $2='author' THEN coalesce(left(lower(nullif(btrim(b.effective_author),'')),128),U&'\\FFFF') ELSE '' END AS author_key
   FROM reviewed b
   WHERE (CASE WHEN starts_with($3,'series:') THEN lower(b.series)=lower(substr($3,8))
     ELSE $3='' OR position(lower($3) in lower(concat_ws(' ',b.effective_title,b.effective_author,b.series,b.narrator,b.original_title)))>0 END)
    AND EXISTS (SELECT 1 FROM present_chapter_files f WHERE f.book_id=b.id AND f.playable)
 ), assigned_tags AS MATERIALIZED (
   SELECT DISTINCT b.id,lower(btrim(g.value#>>'{}')) AS tag
   FROM candidate b JOIN present_chapter_files f ON f.book_id=b.id AND f.content_hash=f.content_sha256
   JOIN source_metadata_snapshots s ON s.source_file_id=f.id AND s.kind='audiobook'
       AND NOT s.metadata_truncated AND s.content_hash=f.content_sha256
   CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.metadata->'genres')='array'
      THEN CASE WHEN jsonb_array_length(s.metadata->'genres')<=32 THEN s.metadata->'genres' ELSE '[]'::jsonb END
      ELSE '[]'::jsonb END) g(value)
   WHERE jsonb_typeof(g.value)='string' AND char_length(btrim(g.value#>>'{}')) BETWEEN 1 AND 80
       AND (g.value#>>'{}') !~ '[[:cntrl:]]'
 ), tag_sets AS MATERIALIZED (
   SELECT id,(array_agg(tag ORDER BY tag COLLATE "C"))[1:32] AS genres,
     CASE WHEN bool_or(tag='fiction') AND NOT bool_or(tag IN ('nonfiction','non-fiction','non fiction')) THEN 'fiction'
          WHEN bool_or(tag IN ('nonfiction','non-fiction','non fiction')) AND NOT bool_or(tag='fiction') THEN 'nonfiction' END AS category
   FROM assigned_tags GROUP BY id
 ), catalog AS MATERIALIZED (
   SELECT b.*,coalesce(t.genres,ARRAY[]::text[]) AS genres,t.category
   FROM candidate b LEFT JOIN tag_sets t USING(id)
 ), genre_facets AS MATERIALIZED (
   SELECT tag AS key,tag AS label,count(*)::int AS count FROM assigned_tags
   GROUP BY tag ORDER BY count DESC,tag COLLATE "C" LIMIT 32
 )`;
const item=(alias:string,progressAlias:string)=>`jsonb_build_object('id',${alias}.id,'title',${alias}.title,'author',${alias}.author,
 'series',${alias}.series,'seriesPosition',${alias}.part,'narrator',${alias}.narrator,'edition',${alias}.edition,
 'chapterCount',(SELECT count(*)::int FROM audiobook_chapters ch WHERE ch.book_id=${alias}.id),'genres',${alias}.genres,'category',${alias}.category,
 'progress',CASE WHEN ${progressAlias}.chapter_id IS NULL OR ${progressAlias}.position_ms NOT BETWEEN 0 AND 9007199254740991 OR ${progressAlias}.revision NOT BETWEEN 0 AND 9007199254740991 THEN NULL ELSE jsonb_build_object('chapterId',${progressAlias}.chapter_id,
 'positionMs',${progressAlias}.position_ms,'completed',${progressAlias}.completed,'revision',${progressAlias}.revision) END)`;
const ordered=(alias:string)=>`${alias}.author_key COLLATE "C",${alias}.title_key COLLATE "C",${alias}.id`;

export class AudiobookBookshelf {
 private pending=0;
 constructor(private readonly db:Pool,private readonly roots:readonly string[],
   private readonly edits?:(client:PoolClient)=>Promise<ShelfEdit[]>) {}
 private async labels(client:PoolClient) {
   return JSON.stringify(((await this.edits?.(client))??[]).map(({position,...row})=>({...row,part:position})));
 }
 private async read<T>(run:(c:PoolClient)=>Promise<T>){
  // Protect the existing app pool from many simultaneous full-catalog requests.
  if(this.pending>=2)throw Error('Bookshelf is busy');
  this.pending++;
  let client:PoolClient|undefined;
  try{
   client=await this.db.connect();
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   await client.query("SET LOCAL statement_timeout='1500ms'; SET LOCAL lock_timeout='500ms'");
   const value=await run(client);await client.query('COMMIT');return value;
  }catch(cause){await client?.query('ROLLBACK').catch(()=>{});throw cause;}
  finally{client?.release();this.pending--;}
 }
 async browse(owner:string,o:ShelfOptions){
  const after=decodeCursor(o);
  return this.read(async client=>{
   const result=(await client.query(`WITH ${verifiedCatalog('$11')},
    filtered AS MATERIALIZED (
      SELECT c.* FROM catalog c WHERE ($4::text IS NULL OR c.category=$4)
       AND ($5::text IS NULL OR EXISTS(SELECT 1 FROM assigned_tags t WHERE t.id=c.id AND t.tag=$5))
    ), page AS MATERIALIZED (
      SELECT c.* FROM filtered c WHERE ($6::text IS NULL OR
         (${ordered('c')})>($6::text COLLATE "C",$7::text COLLATE "C",$8::uuid))
       ORDER BY ${ordered('c')} LIMIT $9
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total,
     (SELECT jsonb_agg(jsonb_build_object('name',s.series,'count',s.n) ORDER BY lower(s.series)) FROM
       (SELECT series,count(*) AS n FROM reviewed WHERE series IS NOT NULL GROUP BY series) s) AS series,
     jsonb_build_object('categories',jsonb_build_object(
       'fiction',(SELECT count(*)::int FROM catalog WHERE category='fiction'),
       'nonfiction',(SELECT count(*)::int FROM catalog WHERE category='nonfiction')),
       'genres',COALESCE((SELECT jsonb_agg(g ORDER BY g.count DESC,g.key COLLATE "C") FROM genre_facets g),'[]'::jsonb)) AS facets,
     COALESCE((SELECT jsonb_agg(jsonb_build_object('item',${item('c','p')},'key',
       jsonb_build_object('author',c.author_key,'title',c.title_key,'id',c.id)) ORDER BY ${ordered('c')})
       FROM page c LEFT JOIN audiobook_progress p ON p.profile_id=$10 AND p.book_id=c.id),'[]'::jsonb) AS rows
    `,[this.roots,o.sort,o.q,o.category,o.genre,after?.author??null,after?.title??null,after?.id??null,o.limit+1,owner,await this.labels(client)])).rows[0];
   const rows=result.rows as {item:unknown;key:Position}[],shown=rows.slice(0,o.limit);
   return {...(this.edits?{series:result.series??[]}:{}),items:shown.map(row=>row.item),nextCursor:rows.length>o.limit?encodeCursor(o,shown.at(-1)!.key):null,total:result.total,facets:result.facets};
  });
 }
 async home(owner:string,personalize:boolean){
  return this.read(async client=>{
   // Opt-out runs no history query. Resume is explicit saved state, separate from telemetry.
   const labels=await this.labels(client);
   let authors:string[]=[],heard:string[]=[];
   if(personalize){
    const history=await client.query<{author:string;id:string}>(`
     WITH ${reviewed('$2')}, recent AS MATERIALIZED (
      SELECT e.book_id FROM listening_events e JOIN listening_settings s ON s.owner_profile_id=e.owner_profile_id AND s.enabled AND e.generation=s.generation
      WHERE e.owner_profile_id=$1 AND e.kind='audiobook' AND e.created_at>CURRENT_TIMESTAMP-interval '90 days'
      ORDER BY e.created_at DESC,e.book_id LIMIT 200)
     SELECT DISTINCT b.id,lower(btrim(b.effective_author)) AS author FROM recent r JOIN reviewed b ON b.id=r.book_id ORDER BY author,b.id`,[owner,labels]);
    authors=[...new Set(history.rows.map(row=>row.author).filter(Boolean))].slice(0,32);
    heard=history.rows.map(row=>row.id);
   }
   const result=(await client.query(`WITH ${verifiedCatalog('$7')},
    recent_progress AS MATERIALIZED (
      SELECT p.* FROM audiobook_progress p JOIN catalog c ON c.id=p.book_id
      WHERE p.profile_id=$4 AND NOT completed ORDER BY updated_at DESC,book_id LIMIT 6
    ), matches AS MATERIALIZED (
      SELECT c.* FROM catalog c WHERE lower(btrim(c.author))=ANY($5::text[]) AND NOT(c.id=ANY($6::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM audiobook_progress p WHERE p.profile_id=$4 AND p.book_id=c.id)
       ORDER BY ${ordered('c')} LIMIT 6
    ), suggestions AS MATERIALIZED (
      SELECT * FROM matches UNION ALL
      (SELECT * FROM catalog c WHERE NOT EXISTS(SELECT 1 FROM matches) ORDER BY ${ordered('c')} LIMIT 6)
    )
    SELECT COALESCE((SELECT jsonb_agg(${item('c','p')} ORDER BY p.updated_at DESC,p.book_id)
       FROM recent_progress p JOIN catalog c ON c.id=p.book_id),'[]'::jsonb) AS resume,
     EXISTS(SELECT 1 FROM matches) AS personalized,
     COALESCE((SELECT jsonb_agg(${item('c','p')} ORDER BY ${ordered('c')})
       FROM suggestions c LEFT JOIN audiobook_progress p ON p.profile_id=$4 AND p.book_id=c.id),'[]'::jsonb) AS suggestions,
     COALESCE((SELECT jsonb_agg(jsonb_build_object('key',g.key,'label',g.label,'count',g.count,'items',g.items) ORDER BY g.count DESC,g.key COLLATE "C")
       FROM (SELECT gf.*,COALESCE((SELECT jsonb_agg(${item('t','p')} ORDER BY ${ordered('t')}) FROM
          (SELECT c.* FROM assigned_tags tag JOIN catalog c ON c.id=tag.id WHERE tag.tag=gf.key ORDER BY ${ordered('c')} LIMIT 6)t
          LEFT JOIN audiobook_progress p ON p.book_id=t.id AND p.profile_id=$4),'[]'::jsonb) AS items
        FROM genre_facets gf ORDER BY count DESC,key COLLATE "C" LIMIT 8)g),'[]'::jsonb) AS genres
    `,[this.roots,'title','',owner,authors,heard,labels])).rows[0];
   return {resume:result.resume,suggestions:{personalized:result.personalized,items:result.suggestions},genres:result.genres};
  });
 }
}
