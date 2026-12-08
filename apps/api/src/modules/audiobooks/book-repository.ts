import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {groupBookSources,segmentsForBookSource,type BookGroupingReview,type BookSource} from './book-catalog.js';
import {orderChapters} from './chapter-order.js';
import {audiobookGroupAliasKey,reviewScope,reviewScopeFingerprint} from './review-snapshot.js';

export interface BookReconcileReport {booksCreated:number;chaptersCreated:number;reviews:number}
type StoredSource={bookId:string;chapterId:string;mediaItemId:string;offset:string;end:string|null;sampleRate:number|null;kind:'whole_file'|'embedded';rootId:string|null};
/** This runs only after a complete, accepted Foundation scan of an explicitly
 * configured audiobook root. Reuse the same lock so the source snapshot cannot
 * race another scanner. It never reads or modifies filesystem bytes. */
export class BookRepository {
 constructor(private readonly database:Pool){}
 async reconcile(rootId:string):Promise<BookReconcileReport>{
  if(typeof rootId!=='string'||!rootId||rootId.length>128||rootId.includes('\0'))throw Error('Invalid audiobook root');
  const client=await this.database.connect();
  try{
   await client.query('BEGIN');
   await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   const report=await this.reconcileInTransaction(rootId,client);
   await client.query('COMMIT');return report;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 /** Caller owns the transaction and must hold the library-reconciliation lock.
  * It must pass an operator-configured audiobook root after source replacement. */
 async reconcileInTransaction(rootId:string,client:PoolClient,paths?:readonly string[]):Promise<BookReconcileReport>{
   if(typeof rootId!=='string'||!rootId||rootId.length>128||rootId.includes('\0'))throw Error('Invalid audiobook root');
   const scanned=await client.query<{root_id:string;relative_path:string;media_item_id:string;title:string;metadata:unknown}>(`SELECT s.root_id,s.relative_path,s.media_item_id,m.title,m.metadata
     FROM source_files s JOIN media_items m ON m.id=s.media_item_id
     WHERE s.root_id=$1 AND s.present=true AND ($2::text[] IS NULL OR s.relative_path=ANY($2))
      AND NOT EXISTS (SELECT 1 FROM audiobook_upload_catalog_sources u WHERE u.media_item_id=s.media_item_id)
      AND NOT EXISTS (SELECT 1 FROM audiobook_upload_group_catalog g WHERE g.root_id=s.root_id
       AND split_part(s.relative_path,'/',1)='book-' || g.group_id::text)
      ORDER BY s.relative_path`,[rootId,paths??null]);
   const sources:BookSource[]=scanned.rows.map(row=>({rootId:row.root_id,relativePath:row.relative_path,mediaItemId:row.media_item_id,title:row.title,metadata:row.metadata&&typeof row.metadata==='object'&&!Array.isArray(row.metadata)?row.metadata as Record<string,unknown>:{}}));
   const grouped=groupBookSources(sources);
   const ids=[...new Set(sources.map(s=>s.mediaItemId))];
   // A partial admin decision protects every candidate in the original scope,
   // not only already-assigned files. Disappearance or a move must not turn a
   // remaining candidate into an automatically admitted standalone book.
   const blocked=new Set<string>();
   if(paths){
    const protectedSources=await client.query<{media_item_id:string}>(`
     SELECT DISTINCT s.media_item_id FROM source_files s JOIN media_items m ON m.id=s.media_item_id
     WHERE s.root_id=$1 AND s.relative_path=ANY($2::text[]) AND EXISTS(
      SELECT 1 FROM audiobook_group_reviews r WHERE r.root_id=s.root_id AND r.resolved_at IS NULL
      AND EXISTS(SELECT 1 FROM audiobook_review_assignments a WHERE a.review_id=r.id)
      AND (r.media_item_id=s.media_item_id OR EXISTS(SELECT 1 FROM audiobook_review_scope_sources x WHERE x.review_id=r.id AND x.media_item_id=s.media_item_id)
       OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(r.group_keys) AS g(k) WHERE
        k='file:'||s.relative_path OR k='work:'||(m.metadata->>'workId') OR (left(k,7)='folder:' AND starts_with(s.relative_path,substring(k from 8)||'/'))))
     )`,[rootId,paths]);
    for(const row of protectedSources.rows)blocked.add(row.media_item_id);
   }else{
   const partial=await client.query<{id:string;group_keys:unknown;media_item_id:string|null}>(`SELECT r.id,r.group_keys,r.media_item_id FROM audiobook_group_reviews r WHERE r.root_id=$1 AND r.resolved_at IS NULL AND EXISTS(SELECT 1 FROM audiobook_review_assignments a WHERE a.review_id=r.id)`,[rootId]);
   if(partial.rows.length){
    const snapshots=await client.query<{review_id:string;media_item_id:string}>('SELECT review_id,media_item_id FROM audiobook_review_scope_sources WHERE review_id=ANY($1::uuid[])',[partial.rows.map(row=>row.id)]);
    const knownReviews=new Set(snapshots.rows.map(row=>row.review_id));for(const row of snapshots.rows)blocked.add(row.media_item_id);
    for(const row of partial.rows){
     const scope=reviewScope(row.group_keys);if(scope.partial||!knownReviews.has(row.id))throw Error('Partial audiobook review scope unavailable');
     for(const source of sources){
      if(source.mediaItemId===row.media_item_id||scope.files.includes(source.relativePath)||scope.folders.some(path=>source.relativePath.startsWith(path+'/'))||typeof source.metadata.workId==='string'&&scope.works.includes(source.metadata.workId))blocked.add(source.mediaItemId);
     }
    }
   }
   }
   const existing=await client.query<StoredSource>(`SELECT s.book_id AS "bookId",s.chapter_id AS "chapterId",s.media_item_id AS "mediaItemId",s.start_sample_offset::text AS offset,s.end_sample_offset::text AS "end",s.sample_rate AS "sampleRate",s.segment_kind AS kind,
     CASE WHEN EXISTS (SELECT 1 FROM audiobook_group_aliases a WHERE a.book_id=s.book_id AND a.root_id=$2) THEN $2 ELSE NULL END AS "rootId"
     FROM audiobook_chapter_sources s
     WHERE s.media_item_id=ANY($1::uuid[])`,[ids,rootId]);
   const links=new Map<string,StoredSource[]>();
   for(const row of existing.rows){const rows=links.get(row.mediaItemId)??[];rows.push(row);links.set(row.mediaItemId,rows);}
   const aliasRows=await client.query<{group_key:string;book_id:string}>('SELECT group_key,book_id FROM audiobook_group_aliases WHERE root_id=$1 AND ($2::text[] IS NULL OR group_key=ANY($2))',[rootId,paths?grouped.candidates.map(group=>audiobookGroupAliasKey(group.groupKey)):null]);
   const aliases=new Map(aliasRows.rows.map(row=>[row.group_key,row.book_id]));
   type NewChapter={id:string;book:string;title:string;order:number;media:string;kind:'whole_file'|'embedded';sampleRate:number|null;start:number;end:number|null};
   const newBooks:Array<{id:string;title:string;author:string|null}>=[],newAliases:Array<{key:string;book:string}>=[],newChapters:NewChapter[]=[];
   const accepted=new Map<string,BookSource[]>();
   const acceptedKeys=new Map<string,string[]>();
   const reviews:BookGroupingReview[]=[...grouped.reviews];
   for(const group of grouped.candidates){
    if(group.sources.some(source=>blocked.has(source.mediaItemId)))continue;
    const matched=group.sources.flatMap(source=>links.get(source.mediaItemId)??[]);
    const foreign=matched.find(row=>!row.rootId);
    if(foreign){reviews.push({rootId,reason:'shared_content',groupKeys:[group.groupKey],mediaItemId:foreign.mediaItemId});continue;}
    const groupKey=audiobookGroupAliasKey(group.groupKey);
    const owned=new Set(matched.map(row=>row.bookId)),alias=aliases.get(groupKey);
    if(owned.size>1||alias&&owned.size>0&&!owned.has(alias)||alias&&owned.size===0){
     reviews.push({rootId,reason:'conflicting_metadata',groupKeys:[group.groupKey]});continue;
    }
    let book=[...owned][0];
    // A new location containing both previously known and unrelated unknown
    // content is not enough evidence of a move; preserve the old book for review.
    if(!alias&&book&&group.sources.some(source=>!(links.get(source.mediaItemId)??[]).some(link=>link.bookId===book))){
     reviews.push({rootId,reason:'conflicting_metadata',groupKeys:[group.groupKey]});continue;
    }
    const changedSegments=book&&group.sources.some(source=>{
     const current=(links.get(source.mediaItemId)??[]).filter(link=>link.bookId===book),wanted=segmentsForBookSource(source);
     if(!current.length)return false;if(!wanted||current.length!==wanted.length)return true;
     return wanted.some(segment=>!current.some(link=>link.kind===segment.kind&&link.offset===String(segment.start)&&link.end===(segment.end===null?null:String(segment.end))&&link.sampleRate===segment.sampleRate));
    });
    if(changedSegments){reviews.push({rootId,reason:'embedded_chapters',groupKeys:[group.groupKey]});continue;}
    if(!book){book=randomUUID();newBooks.push({id:book,title:group.title,author:group.author});}
    if(!alias){newAliases.push({key:groupKey,book});aliases.set(groupKey,book);}
    const combined=accepted.get(book)??[];combined.push(...group.sources);accepted.set(book,combined);
    const keys=acceptedKeys.get(book)??[];keys.push(group.groupKey);acceptedKeys.set(book,keys);
   }
   const previousChapters=await client.query<{id:string;book_id:string;sort_order:number}>('SELECT id,book_id,sort_order FROM audiobook_chapters WHERE book_id=ANY($1::uuid[]) ORDER BY book_id,sort_order,id',[[...accepted.keys()]]);
   const manualRows=await client.query<{book_id:string}>('SELECT DISTINCT book_id FROM audiobook_review_assignments WHERE book_id=ANY($1::uuid[])',[[...accepted.keys()]]);
   const manualBooks=new Set(manualRows.rows.map(row=>row.book_id));
   const chaptersByBook=new Map<string,typeof previousChapters.rows>();
   for(const chapter of previousChapters.rows){const rows=chaptersByBook.get(chapter.book_id)??[];rows.push(chapter);chaptersByBook.set(chapter.book_id,rows);}
   const updates:Array<{id:string;book:string;order:number}>=[];
   for(const [book,bookSources] of accepted){
    const ordered=orderChapters(bookSources.flatMap(source=>(segmentsForBookSource(source)??[]).map(segment=>({source,segment,fileName:source.relativePath,stableKey:`${source.mediaItemId}:${segment.start}`,chapterOffset:segment.start,discNumber:typeof source.metadata.discNumber==='number'?source.metadata.discNumber:null,trackNumber:typeof source.metadata.trackNumber==='number'?source.metadata.trackNumber:null}))));
    const present=new Set<string>(),newRows=new Map<string,NewChapter>();
    const visible=ordered.map(item=>{
     const {source,segment}=item,link=(links.get(source.mediaItemId)??[]).find(link=>link.bookId===book&&link.offset===String(segment.start));
     if(link){present.add(link.chapterId);return link.chapterId;}
     const title=segment.title.replace(/\0/g,' ').trim().slice(0,1024)||'Chapter';
     const row:NewChapter={id:randomUUID(),book,title,order:0,media:source.mediaItemId,kind:segment.kind,sampleRate:segment.sampleRate,start:segment.start,end:segment.end};newRows.set(row.id,row);return row.id;
    });
    const old=chaptersByBook.get(book)??[],nextPresent:Array<string|undefined>=new Array(old.length);let next:string|undefined;
    const oldPresent=old.filter(chapter=>present.has(chapter.id)).map(chapter=>chapter.id),visibleExisting=visible.filter(id=>present.has(id));
    const orderChanged=oldPresent.some((id,index)=>visibleExisting[index]!==id);
    if((old.some(chapter=>!present.has(chapter.id))||manualBooks.has(book))&&(newRows.size>0||orderChanged)){
     reviews.push({rootId,reason:'ambiguous_order',groupKeys:acceptedKeys.get(book)??[]});
     // A tentative moved-folder alias must not be retained for an unresolved book.
     for(let index=newAliases.length-1;index>=0;index--)if(newAliases[index]!.book===book)newAliases.splice(index,1);
     continue;
    }
    for(let i=old.length-1;i>=0;i--){nextPresent[i]=next;if(present.has(old[i]!.id))next=old[i]!.id;}
    const before=new Map<string,string[]>(),after=new Map<string,string[]>(),unanchored:string[]=[];let prior:string|undefined;
    for(const [i,chapter] of old.entries()){
     if(present.has(chapter.id)){prior=chapter.id;continue;}
     const target=nextPresent[i],buckets=target?before:after,anchor=target??prior;
     if(!anchor){unanchored.push(chapter.id);continue;}
     const bucket=buckets.get(anchor)??[];bucket.push(chapter.id);buckets.set(anchor,bucket);
    }
    // Missing chapters keep their prior neighbors; playback can surface the gap
    // instead of silently jumping past it. New files follow current numeric order.
    const combined:string[]=[];
    for(const id of visible)combined.push(...(before.get(id)??[]),id,...(after.get(id)??[]));
    combined.push(...unanchored);
    // The caller's reconciliation lock protects stored order. Avoid replacing
    // indexed chapter tuples which this complete scan leaves unchanged.
    const previousOrder=new Map(old.map(chapter=>[chapter.id,chapter.sort_order]));
    for(const [order,id] of combined.entries()){
     const created=newRows.get(id);if(created){created.order=order;newChapters.push(created);}
     else if(previousOrder.get(id)!==order)updates.push({id,book,order});
    }
   }
   // Batches keep the first large library scan proportional to item count rather
   // than issuing one database round-trip per chapter.
   for(let offset=0;offset<newBooks.length;offset+=500){const batch=newBooks.slice(offset,offset+500);await client.query(`INSERT INTO audiobooks(id,title,author) SELECT * FROM UNNEST($1::uuid[],$2::text[],$3::text[])`,[batch.map(x=>x.id),batch.map(x=>x.title),batch.map(x=>x.author)]);}
   for(let offset=0;offset<newAliases.length;offset+=500){const batch=newAliases.slice(offset,offset+500);await client.query(`INSERT INTO audiobook_group_aliases(root_id,group_key,book_id) SELECT $1,* FROM UNNEST($2::text[],$3::uuid[])`,[rootId,batch.map(x=>x.key),batch.map(x=>x.book)]);}
   for(let offset=0;offset<newChapters.length;offset+=500){const batch=newChapters.slice(offset,offset+500);
    await client.query(`INSERT INTO audiobook_chapters(id,book_id,title,sort_order) SELECT * FROM UNNEST($1::uuid[],$2::uuid[],$3::text[],$4::integer[])`,[batch.map(x=>x.id),batch.map(x=>x.book),batch.map(x=>x.title),batch.map(x=>x.order)]);
    await client.query(`INSERT INTO audiobook_chapter_sources(chapter_id,book_id,media_item_id,segment_kind,sample_rate,start_sample_offset,end_sample_offset) SELECT * FROM UNNEST($1::uuid[],$2::uuid[],$3::uuid[],$4::text[],$5::integer[],$6::bigint[],$7::bigint[])`,[batch.map(x=>x.id),batch.map(x=>x.book),batch.map(x=>x.media),batch.map(x=>x.kind),batch.map(x=>x.sampleRate),batch.map(x=>x.start),batch.map(x=>x.end)]);
   }
   for(let offset=0;offset<updates.length;offset+=500){const batch=updates.slice(offset,offset+500);await client.query(`UPDATE audiobook_chapters c SET sort_order=v.sort_order FROM UNNEST($1::uuid[],$2::uuid[],$3::integer[]) AS v(id,book_id,sort_order) WHERE c.id=v.id AND c.book_id=v.book_id AND c.sort_order IS DISTINCT FROM v.sort_order`,[batch.map(x=>x.id),batch.map(x=>x.book),batch.map(x=>x.order)]);}
   const resolved=await client.query<{id:string;review_key:string;scope_hash:string}>(`SELECT r.id,r.review_key,d.scope_hash FROM audiobook_group_reviews r JOIN audiobook_review_resolutions d ON d.review_id=r.id WHERE r.root_id=$1 AND r.resolved_at IS NOT NULL AND ($2::text[] IS NULL OR r.review_key=ANY($2))`,[rootId,paths?reviews.map(review=>createHash('sha256').update(JSON.stringify([review.reason,[...review.groupKeys].sort(),review.mediaItemId??null])).digest('hex')):null]);
   const resolutions=new Map<string,typeof resolved.rows>();
   for(const row of resolved.rows){const entries=resolutions.get(row.review_key)??[];entries.push(row);resolutions.set(row.review_key,entries);}
   const actionable=new Set<string>();
   for(const review of reviews){
    const reviewKey=createHash('sha256').update(JSON.stringify([review.reason,[...review.groupKeys].sort(),review.mediaItemId??null])).digest('hex');
    // A completed explicit decision survives an identical rescan. Any changed
    // source, chapter ownership, offset, or relevant alias reopens the review.
    let unchanged=false;
    for(const prior of resolutions.get(reviewKey)??[]){
     const current=await reviewScopeFingerprint(client,rootId,review.groupKeys,review.mediaItemId??null,prior.id);
     if(current&&current===prior.scope_hash){unchanged=true;break;}
    }
    if(unchanged)continue;
    actionable.add(reviewKey);
    await client.query(`INSERT INTO audiobook_group_reviews(id,root_id,review_key,reason,group_keys,media_item_id) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT (root_id,review_key) WHERE resolved_at IS NULL DO NOTHING`,[randomUUID(),rootId,reviewKey,review.reason,JSON.stringify(review.groupKeys),review.mediaItemId??null]);
   }
   return {booksCreated:newBooks.length,chaptersCreated:newChapters.length,reviews:actionable.size};
 }
}
