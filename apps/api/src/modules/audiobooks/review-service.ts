import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {segmentsForBookSource,type BookSource} from './book-catalog.js';
import {orderChapters} from './chapter-order.js';
import {audiobookCatalogFingerprint,audiobookGroupAliasKey,reviewScope,reviewScopeFingerprint,scopeWhere} from './review-snapshot.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const timestamp=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const sourceLimit=25;
export const sourcePreviewLimit=1000;
type SourcePage={offset:number;revision:string};
export class AudiobookReviewInputError extends Error {constructor(){super('Invalid review request');}}
export class AudiobookReviewDecisionError extends Error {constructor(readonly code:'STALE_REVIEW'|'REVIEW_BUSY'|'REVIEW_PARTIAL'|'SOURCE_UNAVAILABLE'|'SOURCE_ALREADY_ASSIGNED'|'REVIEW_UNSUPPORTED'|'REVIEW_UNAVAILABLE'|'BOOK_UNAVAILABLE'){super(code);}}
type ReviewRow={id:string;root_id:string;reason:string;group_keys:unknown;group_keys_partial:boolean;group_keys_hash:string;media_item_id:string|null;created_at:string};
type ReviewSummaryRow={id:string;root_id:string;reason:string;created_at:string};
export interface AudiobookReviewSource {sourceId:string;mediaItemId:string;relativePath:string;pathTruncated:boolean;present:boolean;title:string;availability:string;album:string|null;artist:string|null;trackNumber:number|null;discNumber:number|null;durationSeconds:number|null;chapterCount:number|null;chapterMarkersTruncated:boolean;eligible:boolean;assignedBookId:string|null;mappedToBook:boolean;staleAssignment:boolean}
export interface AudiobookReviewSummary {id:string;reason:string;createdAt:string;rootId:string}
export interface AudiobookReviewItem {id:string;reason:string;createdAt:string;rootId:string;revision:string;sourceCount:number;sourcesTruncated:boolean;sourceMatchingPartial:boolean;canAssign:boolean;assignmentUnavailableReason:'REVIEW_UNSUPPORTED'|'REVIEW_PARTIAL'|'NO_ELIGIBLE_SOURCES'|null;sources:AudiobookReviewSource[];sourceOffset:number;nextSourceOffset:number|null;canPreviewGrouping:boolean;manualChapterOrder?:true;savedOrderBook?:{id:string;title:string}}
export interface AudiobookReviewDecision {revision:string;sourceIds:string[];selectionDigest?:string;orderMode?:'manual';target:{kind:'new';title:string;author?:string}|{kind:'existing';bookId:string}}
const supportedReasons=new Set(['ambiguous_work','ambiguous_parts','conflicting_metadata']);
function exactDiscFolder(row:ReviewRow,sourceCount:number):string|undefined{
 if(row.reason!=='ambiguous_disc'||row.group_keys_partial||row.media_item_id!==null||sourceCount<2||sourceCount>sourceLimit)return;
 if(!Array.isArray(row.group_keys)||row.group_keys.length!==1||typeof row.group_keys[0]!=='string'||!row.group_keys[0].startsWith('folder:'))return;
 const folder=row.group_keys[0].slice(7);
 if(folder.length>3999||folder.includes('\\')||folder.includes('\0')||folder.split('/').some(part=>!part||part==='.'||part==='..'||part.includes(':')))return;
 return folder;
}

type DiscSource={source_id:string;media_item_id:string;relative_path:string;title:string;metadata:unknown;kind:string;availability:string;present:boolean;mapped:boolean;assigned_media_id:string|null;aliased:boolean};
function verifyDiscSources(row:ReviewRow,folder:string,sources:DiscSource[]){
 const identities=new Set<string>(),discs=new Set<number>(),media=new Set<string>();
 let conflicted=false;
 const key=(value:unknown)=>typeof value==='string'&&value.length<=1024
  ? value.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase():'';
 for(const source of sources){
  if(!source.present||source.kind!=='audiobook'||source.availability!=='ready'||source.mapped||source.assigned_media_id||source.aliased||
   !validSourcePath(source.relative_path)||!source.relative_path.startsWith(folder+'/')||!source.metadata||typeof source.metadata!=='object'||Array.isArray(source.metadata))return false;
  const rest=source.relative_path.slice(folder.length+1).split('/');
  const disc=rest.length===2?/^(?:disc|disk|cd)[\s._-]*(\d+)$/i.exec(rest[0]??''):null;
  const number=Number(disc?.[1]);
  if(!Number.isSafeInteger(number)||number<1||media.has(source.media_item_id))return false;
  const metadata=source.metadata as Record<string,unknown>,album=key(metadata.album),author=key(metadata.albumartist)||key(metadata.artist);
  if(!album||!author||metadata.workId!=null&&(typeof metadata.workId!=='string'||metadata.workId.trim()))return false;
  const segments=segmentsForBookSource({rootId:row.root_id,relativePath:source.relative_path,title:source.title,mediaItemId:source.media_item_id,metadata});
  if(segments?.length!==1||segments[0]?.kind!=='whole_file')return false;
  discs.add(number);
  media.add(source.media_item_id);
  identities.add(JSON.stringify([album,author]));
  if(typeof metadata.discNumber==='number'&&Number.isSafeInteger(metadata.discNumber)&&metadata.discNumber>0&&metadata.discNumber!==number)conflicted=true;
 }
 return conflicted&&discs.size>=2&&identities.size===1;
}

function exactLargeFolder(row:ReviewRow,sourceCount:number):string|undefined{
 if(row.reason!=='large_folder'||row.group_keys_partial||row.media_item_id!==null||sourceCount<=300||sourceCount>sourcePreviewLimit)return;
 if(!Array.isArray(row.group_keys)||row.group_keys.length!==1||typeof row.group_keys[0]!=='string'||!row.group_keys[0].startsWith('folder:'))return;
 const folder=row.group_keys[0].slice(7);
 if(folder.length>3999||folder.includes('\\')||folder.includes('\0')||folder.split('/').some(part=>!part||part==='.'||part==='..'||part.includes(':')))return;
 return folder;
}

type Cursor={createdAt:string;id:string};
function decodeCursor(input:string|undefined):Cursor|undefined {
 if(input===undefined)return undefined;
 if(typeof input!=='string'||input.length>512||!/^[A-Za-z0-9_-]+$/.test(input))throw new AudiobookReviewInputError();
 try{
  const value:unknown=JSON.parse(Buffer.from(input,'base64url').toString('utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error();
  const body=value as Record<string,unknown>;
  if(Object.keys(body).length!==2||typeof body.createdAt!=='string'||!timestamp.test(body.createdAt)||body.createdAt.startsWith('0000-')||!Number.isFinite(Date.parse(body.createdAt))||new Date(body.createdAt).toISOString().slice(0,19)!==body.createdAt.slice(0,19)||typeof body.id!=='string'||!uuid.test(body.id))throw Error();
  return {createdAt:body.createdAt,id:body.id};
 }catch{throw new AudiobookReviewInputError();}
}
const encodeCursor=(value:Cursor)=>Buffer.from(JSON.stringify(value)).toString('base64url');
const finiteNumber=(value:string|null)=>{if(value===null||value.length>40||!value.trim())return null;const n=Number(value);return Number.isFinite(n)?n:null;};
const validSourcePath=(path:string)=>path.length>0&&path.length<=4000&&!path.startsWith('/')&&!path.includes('\\')&&!path.includes('\0')&&!path.split('/').some(part=>!part||part==='.'||part==='..'||part.includes(':'))&&/\.(?:mp3|m4a|aac|flac|wav|ogg|oga|opus|m4b)$/i.test(path);
export async function appendReviewChapters(client:PoolClient,bookId:string,sources:readonly BookSource[],
 identities:readonly {mediaItemId:string;sourceId:string}[],sourceIds:readonly string[],manual:boolean,
 confirmed?:{chapters:readonly {sourceId:string;title:string}[]}){
   const maximum=(await client.query<{n:number}>('SELECT COALESCE(MAX(sort_order),-1)::integer AS n FROM audiobook_chapters WHERE book_id=$1',[bookId])).rows[0]!.n;
   const sourceByMedia=new Map(identities.map(source=>[source.mediaItemId,source.sourceId]));
   const orderedSources=sources.flatMap(source=>(segmentsForBookSource(source)??[]).map(segment=>({source,segment,fileName:source.relativePath,stableKey:`${source.mediaItemId}:${segment.start}`,chapterOffset:segment.start,discNumber:typeof source.metadata.discNumber==='number'?source.metadata.discNumber:null,trackNumber:typeof source.metadata.trackNumber==='number'?source.metadata.trackNumber:null})));
   const ordered=manual?orderedSources.sort((a,b)=>sourceIds.indexOf(sourceByMedia.get(a.source.mediaItemId)!)-sourceIds.indexOf(sourceByMedia.get(b.source.mediaItemId)!)):orderChapters(orderedSources);
   if(!ordered.length||maximum+ordered.length>2147483647)throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
   if(confirmed){
    if(ordered.length!==confirmed.chapters.length||ordered.some((item,index)=>{
     const preview=confirmed!.chapters[index]!;
     return preview.sourceId!==sourceByMedia.get(item.source.mediaItemId)||preview.title!==item.segment.title;
    }))throw new AudiobookReviewDecisionError('STALE_REVIEW');
   }
   const chapters=ordered.map((item,index)=>({id:randomUUID(),bookId,order:maximum+index+1,mediaId:item.source.mediaItemId,...item.segment}));
   for(let offset=0;offset<chapters.length;offset+=500){const batch=chapters.slice(offset,offset+500);
    await client.query('INSERT INTO audiobook_chapters(id,book_id,title,sort_order) SELECT * FROM UNNEST($1::uuid[],$2::uuid[],$3::text[],$4::integer[])',[batch.map(x=>x.id),batch.map(x=>x.bookId),batch.map(x=>x.title),batch.map(x=>x.order)]);
    await client.query('INSERT INTO audiobook_chapter_sources(chapter_id,book_id,media_item_id,segment_kind,sample_rate,start_sample_offset,end_sample_offset) SELECT * FROM UNNEST($1::uuid[],$2::uuid[],$3::uuid[],$4::text[],$5::integer[],$6::bigint[],$7::bigint[])',[batch.map(x=>x.id),batch.map(x=>x.bookId),batch.map(x=>x.mediaId),batch.map(x=>x.kind),batch.map(x=>x.sampleRate),batch.map(x=>x.start),batch.map(x=>x.end)]);
   }
}

const summarySelect=`SELECT r.id,r.root_id,r.reason,to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM audiobook_group_reviews r`;
const reviewSelect=`SELECT r.id,r.root_id,r.reason,
 CASE WHEN jsonb_typeof(r.group_keys)='array' THEN CASE WHEN jsonb_array_length(r.group_keys)<=100 AND octet_length(r.group_keys::text)<=65536 THEN r.group_keys ELSE '[]'::jsonb END ELSE '[]'::jsonb END AS group_keys,
 CASE WHEN jsonb_typeof(r.group_keys)='array' THEN jsonb_array_length(r.group_keys)>100 OR octet_length(r.group_keys::text)>65536 ELSE true END AS group_keys_partial,
 encode(sha256(convert_to(r.group_keys::text,'UTF8')),'hex') AS group_keys_hash,r.media_item_id,
 to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM audiobook_group_reviews r`;

/** Read-only, admin-facing view. Revision covers all source rows and their media
 * metadata in the stored root, not merely the bounded visible sample. It detects
 * changes; it is not an authorization token or sufficient approval to mutate. */
// Match destination ownership under the same scan lock as the catalog update.
export const writableBookPredicate = `
  EXISTS (SELECT 1 FROM audiobook_group_aliases ga WHERE ga.book_id=b.id AND ga.root_id=ANY($2::text[]))
  AND NOT EXISTS (SELECT 1 FROM audiobook_group_aliases ga WHERE ga.book_id=b.id AND NOT (ga.root_id=ANY($2::text[])))
  AND NOT EXISTS (SELECT 1 FROM audiobook_chapter_sources cs
    WHERE cs.book_id=b.id AND (NOT EXISTS (SELECT 1 FROM source_files sf
      WHERE sf.media_item_id=cs.media_item_id AND sf.root_id=ANY($2::text[]))
    OR EXISTS (SELECT 1 FROM source_files sf WHERE sf.media_item_id=cs.media_item_id AND NOT (sf.root_id=ANY($2::text[])))))`;
export class AudiobookReviewService {
 private readonly rootIds:readonly string[];
 constructor(private readonly database:Pool,rootIds:readonly string[]){
  if(!Array.isArray(rootIds)||rootIds.length>32||rootIds.some(id=>typeof id!=='string'||!id||id.length>128||id.includes('\0'))||new Set(rootIds).size!==rootIds.length)throw new AudiobookReviewInputError();
  this.rootIds=[...rootIds];
 }
 private async read<T>(fn:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.database.connect();
  try{await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');await client.query("SET LOCAL statement_timeout = '15000ms'");const value=await fn(client);await client.query('COMMIT');return value;}
  catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 async list(input:{limit:number;cursor?:string}):Promise<{items:AudiobookReviewSummary[];nextCursor:string|null}>{
  if(!input||!Number.isInteger(input.limit)||input.limit<1||input.limit>25)throw new AudiobookReviewInputError();
  const anchor=decodeCursor(input.cursor);
  return this.read(async client=>{
   const rows=(await client.query<ReviewSummaryRow>(`${summarySelect} WHERE r.resolved_at IS NULL AND r.root_id=ANY($4::text[]) AND ($1::timestamptz IS NULL OR (r.created_at,r.id)>($1::timestamptz,$2::uuid)) ORDER BY r.created_at,r.id LIMIT $3`,[anchor?.createdAt??null,anchor?.id??null,input.limit+1,this.rootIds])).rows;
   const current=rows.slice(0,input.limit);
   const items=current.map(row=>({id:row.id,reason:row.reason.slice(0,128),createdAt:row.created_at,rootId:row.root_id}));
   const last=current.at(-1);return {items,nextCursor:rows.length>input.limit&&last?encodeCursor({createdAt:last.created_at,id:last.id}):null};
  });
 }
 async get(id:string,page?:SourcePage):Promise<AudiobookReviewItem|null>{
  if(typeof id!=='string'||!uuid.test(id)||page&&(!Number.isInteger(page.offset)||page.offset<sourceLimit||page.offset>=sourcePreviewLimit||page.offset%sourceLimit!==0||!/^[a-f0-9]{64}$/.test(page.revision)))throw new AudiobookReviewInputError();
  return this.read(async client=>{const row=(await client.query<ReviewRow>(`${reviewSelect} WHERE r.id=$1 AND r.resolved_at IS NULL AND r.root_id=ANY($2::text[])`,[id,this.rootIds])).rows[0];return row?this.describe(client,row,new Map(),page):null;});
 }
 /** Preview an exact subset of large, known grouping evidence. This never
  * grants assignment or treats a page as evidence of complete ownership. */
 async preview(id:string,input:unknown){
  const draft=input as {revision?:unknown;sourceIds?:unknown;orderMode?:unknown}|null;
  if(!uuid.test(id)||!draft||typeof draft!=='object'||Array.isArray(draft)||!['revision,sourceIds','orderMode,revision,sourceIds'].includes(Object.keys(draft).sort().join())||draft.orderMode!==undefined&&draft.orderMode!=='manual'||
    typeof draft.revision!=='string'||!/^[a-f0-9]{64}$/.test(draft.revision)||!Array.isArray(draft.sourceIds)||
    !draft.sourceIds.length||draft.sourceIds.length>sourceLimit||draft.sourceIds.some(value=>typeof value!=='string'||!uuid.test(value))||
    new Set(draft.sourceIds).size!==draft.sourceIds.length)throw new AudiobookReviewInputError();
  const {revision,sourceIds}=draft,manual=draft.orderMode==='manual';
  return this.read(async client=>{
   const row=(await client.query<ReviewRow>(`${reviewSelect} WHERE r.id=$1 AND r.resolved_at IS NULL AND r.root_id=ANY($2::text[])`,[id,this.rootIds])).rows[0];
   if(!row)throw new AudiobookReviewDecisionError('REVIEW_UNAVAILABLE');
   const detail=await this.describe(client,row,new Map());
   if(detail.revision!==revision)throw new AudiobookReviewDecisionError('STALE_REVIEW');
   if(manual!==!!detail.manualChapterOrder||!manual&&!supportedReasons.has(row.reason)&&!exactLargeFolder(row,detail.sourceCount))throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
   if(!detail.canPreviewGrouping||manual&&sourceIds.length!==detail.sourceCount)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
   const selected=await this.previewSelection(client,row,revision,sourceIds as string[],manual);
   const {requiredBook}=await this.confirmationScope(client,row,detail.sourceCount);
   return {...selected,...(requiredBook?{requiredBook}:{})};
  });
 }
 private async previewSelection(client:PoolClient,row:ReviewRow,revision:string,sourceIds:readonly string[],manual=false){
   const scope=reviewScope(row.group_keys);
   type Candidate={source_id:string;media_item_id:string;relative_path:string;title:string;metadata:unknown;eligible:boolean};
   const rows=(await client.query<Candidate>(`WITH candidates AS MATERIALIZED (
    SELECT s.id,s.media_item_id,s.relative_path,s.present,m.availability,m.kind,left(m.title,1024) AS title,
     CASE WHEN s.id=ANY($6::uuid[]) AND octet_length(m.metadata::text)<=262144 THEN m.metadata END AS metadata,
     count(*) OVER(PARTITION BY s.media_item_id) AS aliases
    FROM source_files s JOIN media_items m ON m.id=s.media_item_id WHERE ${scopeWhere}
   ) SELECT c.id AS source_id,c.media_item_id,left(c.relative_path,4096) AS relative_path,c.title,c.metadata,
    (c.present AND c.availability='ready' AND c.kind='audiobook' AND c.aliases=1 AND length(c.relative_path)<=4000
     AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources cs WHERE cs.media_item_id=c.media_item_id)
     AND NOT EXISTS(SELECT 1 FROM audiobook_review_assignments ra WHERE ra.source_id=c.id OR ra.media_item_id=c.media_item_id)) AS eligible
    FROM candidates c WHERE c.id=ANY($6::uuid[])`,[row.root_id,scope.files,scope.folders,scope.works,row.media_item_id,sourceIds])).rows;
   if(rows.length!==sourceIds.length||rows.some(item=>!item.eligible||!validSourcePath(item.relative_path)||!item.metadata||
    typeof item.metadata!=='object'||Array.isArray(item.metadata)))throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
   const chapters=rows.flatMap(item=>{
    const source:BookSource={rootId:row.root_id,mediaItemId:item.media_item_id,relativePath:item.relative_path,title:item.title,metadata:item.metadata as Record<string,unknown>};
    const segments=segmentsForBookSource(source);
    if(!segments)throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
    return segments.map(segment=>({sourceId:item.source_id,title:segment.title,fileName:source.relativePath,stableKey:`${source.mediaItemId}:${segment.start}`,
     chapterOffset:segment.start,discNumber:typeof source.metadata.discNumber==='number'?source.metadata.discNumber:null,
     trackNumber:typeof source.metadata.trackNumber==='number'?source.metadata.trackNumber:null}));
   });
   if(chapters.length>sourcePreviewLimit)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
   const ordered=manual?chapters.sort((a,b)=>sourceIds.indexOf(a.sourceId)-sourceIds.indexOf(b.sourceId)):orderChapters(chapters);
   const selectionDigest=createHash('sha256').update(JSON.stringify([manual?'audiobook-grouping-manual-order-v1':'audiobook-grouping-selection-v1',row.id,revision,
    ordered.map(chapter=>[chapter.sourceId,chapter.stableKey,chapter.chapterOffset,chapter.title])])).digest('hex');
   return {reviewId:row.id,revision,sourceCount:rows.length,selectionDigest,chapters:ordered.map(({sourceId,title})=>({sourceId,title}))};
 }
 /** Protect only a complete, unique embedded source; never infer ownership
  * from one matching chapter or a file that is also present in another root. */
 private async verifiedEmbeddedOwner(client:PoolClient,rootId:string,sourceId:string,mediaId:string,count:number){
  if(count<2||count>sourcePreviewLimit)return false;
  const source=(await client.query<{path:string;title:string;metadata:Record<string,unknown>}>(`
   SELECT s.relative_path AS path,left(m.title,1024) AS title,m.metadata
   FROM source_files s JOIN media_items m ON m.id=s.media_item_id
   WHERE s.id=$1 AND s.root_id=$2 AND m.id=$3 AND s.present AND m.availability='ready' AND m.kind='audiobook'
    AND s.content_hash=m.content_sha256 AND octet_length(m.metadata::text)<=262144
    AND NOT EXISTS(SELECT 1 FROM source_files sibling WHERE sibling.media_item_id=s.media_item_id AND sibling.id<>s.id)
   `,[sourceId,rootId,mediaId])).rows[0];
  if(!source||!validSourcePath(source.path)||!source.metadata||typeof source.metadata!=='object'||Array.isArray(source.metadata))return false;
  const segments=segmentsForBookSource({rootId,mediaItemId:mediaId,relativePath:source.path,title:source.title,metadata:source.metadata});
  if(!segments||segments.length!==count||segments.some(segment=>segment.kind!=='embedded'))return false;
  const mappings=(await client.query<{kind:string;rate:number;start:string;end:string|null}>(`
   SELECT segment_kind AS kind,sample_rate AS rate,start_sample_offset::text AS start,end_sample_offset::text AS "end"
   FROM audiobook_chapter_sources WHERE media_item_id=$1 ORDER BY start_sample_offset LIMIT $2
  `,[mediaId,sourcePreviewLimit+1])).rows;
  return mappings.length===count&&mappings.every((mapping,index)=>{
   const segment=segments[index]!;
   return mapping.kind==='embedded'&&mapping.rate===segment.sampleRate&&mapping.start===String(segment.start)&&
    mapping.end===(segment.end===null?null:String(segment.end));
  });
 }
 private async confirmationScope(client:PoolClient,row:ReviewRow,expectedCount:number){
  const scope=reviewScope(row.group_keys);
  const exactFolder=exactLargeFolder(row,expectedCount)??null;
  type Evidence={sourceId:string;mediaItemId:string;decisionBook:string|null;decisionMedia:string|null;
    mappedBooks:string[];mappings:number;whole:boolean;canPreserve:boolean;directLargeAudio:boolean};
  const all=await client.query<Evidence>(`SELECT s.id AS "sourceId",s.media_item_id AS "mediaItemId",
   ra.book_id AS "decisionBook",ra.media_item_id AS "decisionMedia",links.books AS "mappedBooks",links.n AS mappings,
   links.whole, s.present AND m.availability='ready' AND m.kind='audiobook' AS "canPreserve",
   ($8::text IS NULL OR (s.present AND m.kind='audiobook' AND m.availability='ready' AND
    left(s.relative_path,length($8)+1)=$8||'/' AND strpos(substr(s.relative_path,length($8)+2),'/')=0 AND
    NULLIF(btrim(m.metadata->>'workId'),'') IS NULL)) AS "directLargeAudio"
   FROM source_files s JOIN media_items m ON m.id=s.media_item_id
   LEFT JOIN audiobook_review_assignments ra ON ra.review_id=$6 AND ra.source_id=s.id
   CROSS JOIN LATERAL (SELECT COALESCE(array_agg(DISTINCT cs.book_id),'{}'::uuid[]) AS books,count(*)::integer AS n,
    COALESCE(bool_and(cs.segment_kind='whole_file'),false) AS whole
    FROM audiobook_chapter_sources cs WHERE cs.media_item_id=s.media_item_id) links
   WHERE ${scopeWhere} LIMIT $7`,[row.root_id,scope.files,scope.folders,scope.works,row.media_item_id,row.id,sourcePreviewLimit+1,exactFolder]);
  if(all.rows.length!==expectedCount||expectedCount>sourcePreviewLimit)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
  // Folder keys can match nested books the scanner treated separately. An
  // expanded prefix match is not an exact inventory for large-folder review.
  if(exactFolder&&(all.rows.some(source=>!source.directLargeAudio)||new Set(all.rows.map(source=>source.mediaItemId)).size!==all.rows.length))
   throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
  const protectedSources=new Set<string>(),protectedBooks=new Set<string>();
  let embeddedSources=0,embeddedSegments=0;
  for(const source of all.rows){
   if(source.decisionMedia!==null){
    if(source.decisionMedia!==source.mediaItemId||source.mappedBooks.length!==1||source.decisionBook!==source.mappedBooks[0])throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
   }else if(source.mappings){
    if(!source.canPreserve||source.mappedBooks.length!==1)throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
    // Prove each complete embedded part, while bounding both lookup count
    // and aggregate geometry rows for the entire review.
    if(!(source.whole&&source.mappings===1)){
     embeddedSegments+=source.mappings;
     if(++embeddedSources>8||embeddedSegments>sourcePreviewLimit||
       !await this.verifiedEmbeddedOwner(client,row.root_id,source.sourceId,source.mediaItemId,source.mappings))
      throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
    }
    protectedSources.add(source.sourceId);
    protectedBooks.add(source.mappedBooks[0]!);
   }
  }
  if(protectedBooks.size>1)throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
  const existing=[...protectedBooks][0];
  let requiredBook:{id:string;title:string}|undefined;
  if(existing){
   if(all.rows.some(source=>source.decisionBook&&source.decisionBook!==existing))throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
   requiredBook=(await client.query<{id:string;title:string}>(`SELECT b.id,left(b.title,1024) AS title FROM audiobooks b WHERE b.id=$1
    AND EXISTS(SELECT 1 FROM audiobook_group_aliases a WHERE a.book_id=b.id AND a.root_id=$2)`,[existing,row.root_id])).rows[0];
   if(!requiredBook)throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
  }
  return {sources:all.rows,protectedSources,requiredBook};
 }
 async assignWithinRoots(id:string,actorId:string,input:AudiobookReviewDecision){
  return this.assign(id,actorId,input,true);
 }
 async assign(id:string,actorId:string,input:AudiobookReviewDecision,restrictDestination=false):Promise<{bookId:string;assigned:number;complete:boolean}>{
  if(typeof id!=='string'||!uuid.test(id)||typeof actorId!=='string'||!uuid.test(actorId)||!input||typeof input!=='object'||Array.isArray(input)||!['revision,sourceIds,target','revision,selectionDigest,sourceIds,target','orderMode,revision,sourceIds,target','orderMode,revision,selectionDigest,sourceIds,target'].includes(Object.keys(input).sort().join())||input.orderMode!==undefined&&input.orderMode!=='manual'||input.selectionDigest!==undefined&&(typeof input.selectionDigest!=='string'||!/^[a-f0-9]{64}$/.test(input.selectionDigest))||typeof input.revision!=='string'||!/^[a-f0-9]{64}$/.test(input.revision)||!Array.isArray(input.sourceIds)||input.sourceIds.length<1||input.sourceIds.length>25||input.sourceIds.some(source=>typeof source!=='string'||!uuid.test(source))||new Set(input.sourceIds).size!==input.sourceIds.length||!input.target||typeof input.target!=='object'||Array.isArray(input.target))throw new AudiobookReviewInputError();
  const target=input.target;
  if(target.kind==='new'){
   if(Object.keys(target).some(key=>!['kind','title','author'].includes(key))||typeof target.title!=='string'||!target.title.trim()||target.title.length>1024||/[\u0000-\u001f]/.test(target.title)||target.author!==undefined&&(typeof target.author!=='string'||target.author.length>1024||/[\u0000-\u001f]/.test(target.author)))throw new AudiobookReviewInputError();
  }else if(target.kind==='existing'){
   if(Object.keys(target).sort().join()!=='bookId,kind'||typeof target.bookId!=='string'||!uuid.test(target.bookId))throw new AudiobookReviewInputError();
  }else throw new AudiobookReviewInputError();
  const client=await this.database.connect();let locked=false,inTransaction=false,discard:Error|undefined;
  try{
   // Acquire the same lock as scans before opening the repeatable-read snapshot.
   // try-lock keeps an admin request bounded during a long library scan.
   const lock=await client.query<{acquired:boolean}>("SELECT pg_try_advisory_lock(hashtext('library-reconciliation')) AS acquired");
   if(!lock.rows[0]?.acquired)throw new AudiobookReviewDecisionError('REVIEW_BUSY');locked=true;
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');inTransaction=true;
   await client.query("SET LOCAL statement_timeout = '15000ms'");
   const row=(await client.query<ReviewRow>(`${reviewSelect} WHERE r.id=$1 AND r.resolved_at IS NULL AND r.root_id=ANY($2::text[]) FOR UPDATE`,[id,this.rootIds])).rows[0];
   if(!row)throw new AudiobookReviewDecisionError('REVIEW_UNAVAILABLE');
   if(target.kind==='existing'){
    const allowed=restrictDestination
     ?await client.query(`SELECT b.id FROM audiobooks b WHERE b.id=$1 AND ${writableBookPredicate} FOR UPDATE OF b`,[target.bookId,this.rootIds])
     :await client.query('SELECT id FROM audiobooks WHERE id=$1 FOR UPDATE',[target.bookId]);
    if(!allowed.rowCount)throw new AudiobookReviewDecisionError('BOOK_UNAVAILABLE');
   }
   const detail=await this.describe(client,row,new Map());
   if(detail.revision!==input.revision)throw new AudiobookReviewDecisionError('STALE_REVIEW');
   const manual=input.orderMode==='manual';
   if(manual!==!!detail.manualChapterOrder||manual&&(target.kind!=='new'||!input.selectionDigest)
     ||!manual&&!supportedReasons.has(row.reason)&&!(input.selectionDigest&&exactLargeFolder(row,detail.sourceCount)))throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
   if(detail.sourceMatchingPartial)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
   let scopeSources: {sourceId:string;mediaItemId:string}[]=detail.sources;
   let protectedSources=new Set<string>();
   let confirmed: Awaited<ReturnType<AudiobookReviewService['previewSelection']>>|undefined;
   if(input.selectionDigest!==undefined){
    if(!detail.canPreviewGrouping||manual&&input.sourceIds.length!==detail.sourceCount)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
    confirmed=await this.previewSelection(client,row,detail.revision,input.sourceIds,manual);
    if(confirmed.selectionDigest!==input.selectionDigest)throw new AudiobookReviewDecisionError('STALE_REVIEW');
    const scope=await this.confirmationScope(client,row,detail.sourceCount);
    if(scope.requiredBook&&(target.kind!=='existing'||target.bookId!==scope.requiredBook.id))throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
    scopeSources=scope.sources;
    protectedSources=scope.protectedSources;
   }else{
    if(detail.sourcesTruncated)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
    if(detail.assignmentUnavailableReason==='REVIEW_UNSUPPORTED')throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
    const selected=input.sourceIds.map(sourceId=>detail.sources.find(source=>source.sourceId===sourceId));
    if(selected.some(source=>!source))throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
    if(selected.some(source=>source!.assignedBookId||source!.staleAssignment))throw new AudiobookReviewDecisionError('SOURCE_ALREADY_ASSIGNED');
    if(selected.some(source=>!source!.eligible)||new Set(selected.map(source=>source!.mediaItemId)).size!==selected.length)throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
   }
   type Source={id:string;media_item_id:string;relative_path:string;present:boolean;title:string;metadata:unknown;availability:string};
   const lockedSources=await client.query<Source>(`SELECT s.id,s.media_item_id,s.relative_path,s.present,CASE WHEN $3::boolean THEN left(m.title,1024) ELSE m.title END AS title,m.metadata,m.availability FROM source_files s JOIN media_items m ON m.id=s.media_item_id WHERE s.root_id=$1 AND s.id=ANY($2::uuid[]) FOR UPDATE OF s,m`,[row.root_id,input.sourceIds,!!confirmed]);
   if(lockedSources.rows.length!==input.sourceIds.length)throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
   const sources:BookSource[]=lockedSources.rows.map(source=>{
    const metadata=source.metadata&&typeof source.metadata==='object'&&!Array.isArray(source.metadata)?source.metadata as Record<string,unknown>:null;
    if(!source.present||source.availability!=='ready'||!validSourcePath(source.relative_path)||!metadata||Buffer.byteLength(JSON.stringify(metadata),'utf8')>262144||!segmentsForBookSource({rootId:row.root_id,relativePath:source.relative_path,mediaItemId:source.media_item_id,title:source.title,metadata}))throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
    return {rootId:row.root_id,relativePath:source.relative_path,mediaItemId:source.media_item_id,title:source.title,metadata};
   });
   const already=await client.query('SELECT 1 FROM audiobook_chapter_sources WHERE media_item_id=ANY($1::uuid[]) LIMIT 1',[sources.map(source=>source.mediaItemId)]);
   if(already.rowCount)throw new AudiobookReviewDecisionError('SOURCE_ALREADY_ASSIGNED');
   await client.query('INSERT INTO audiobook_review_scope_sources(review_id,source_id,media_item_id) SELECT $1,* FROM UNNEST($2::uuid[],$3::uuid[]) ON CONFLICT DO NOTHING',[row.id,scopeSources.map(source=>source.sourceId),scopeSources.map(source=>source.mediaItemId)]);
   const bookId=target.kind==='existing'?target.bookId:randomUUID();
   if(target.kind==='new')await client.query('INSERT INTO audiobooks(id,title,author) VALUES($1,$2,$3)',[bookId,target.title.trim(),target.author?.trim()||null]);
   const alias=createHash('sha256').update(`manual-review:${row.id}:${bookId}`).digest('hex');
   await client.query('INSERT INTO audiobook_group_aliases(root_id,group_key,book_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[row.root_id,alias,bookId]);
   const aliasOwner=await client.query<{book_id:string}>('SELECT book_id FROM audiobook_group_aliases WHERE root_id=$1 AND group_key=$2',[row.root_id,alias]);
   if(aliasOwner.rows[0]?.book_id!==bookId)throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
   await appendReviewChapters(client,bookId,sources,lockedSources.rows.map(source=>({mediaItemId:source.media_item_id,sourceId:source.id})),input.sourceIds,manual,confirmed);
   await client.query('INSERT INTO audiobook_review_assignments(review_id,source_id,media_item_id,book_id,actor_profile_id) SELECT $1,* FROM UNNEST($2::uuid[],$3::uuid[],$4::uuid[],$5::uuid[])',[row.id,lockedSources.rows.map(source=>source.id),lockedSources.rows.map(source=>source.media_item_id),lockedSources.rows.map(()=>bookId),lockedSources.rows.map(()=>actorId)]);
   const assigned=await client.query<{source_id:string;media_item_id:string}>('SELECT source_id,media_item_id FROM audiobook_review_assignments WHERE review_id=$1',[row.id]);
   const matches=new Map(assigned.rows.map(assignment=>[assignment.source_id,assignment.media_item_id]));
   const complete=detail.sourceCount===scopeSources.length&&scopeSources.every(source=>protectedSources.has(source.sourceId)||matches.get(source.sourceId)===source.mediaItemId);
   if(complete){
    const fingerprint=await reviewScopeFingerprint(client,row.root_id,row.group_keys,row.media_item_id,row.id);
    if(!fingerprint)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
    await client.query('INSERT INTO audiobook_review_resolutions(review_id,scope_hash) VALUES($1,$2)',[row.id,fingerprint]);
    await client.query('UPDATE audiobook_group_reviews SET resolved_at=CURRENT_TIMESTAMP WHERE id=$1',[row.id]);
   }
   await client.query('INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),actorId,'audiobook.review.assign','audiobook_review',row.id,JSON.stringify({bookId,sourceIds:input.sourceIds,complete})]);
   await client.query('COMMIT');inTransaction=false;return {bookId,assigned:sources.length,complete};
  }catch(error){
   if(inTransaction)try{await client.query('ROLLBACK');}catch{discard=Error('Database cleanup failed');}
   if(error&&typeof error==='object'&&'code' in error&&(error as {code:unknown}).code==='40001')throw new AudiobookReviewDecisionError('STALE_REVIEW');
   throw error;
  }finally{
   if(locked)try{await client.query("SELECT pg_advisory_unlock(hashtext('library-reconciliation'))");}catch{discard=Error('Database lock cleanup failed');}
   client.release(discard);
  }
 }
 private async describe(client:PoolClient,row:ReviewRow,roots:Map<string,string>,page?:SourcePage):Promise<AudiobookReviewItem>{
  let rootHash=roots.get(row.root_id);
  if(!rootHash){
   const result=await client.query<{digest:string}>(`SELECT encode(sha256(convert_to(COALESCE(string_agg(encode(sha256(convert_to(
     jsonb_build_array(s.id,s.root_id,s.relative_path,s.present,s.content_hash,s.media_item_id,m.title,m.kind,m.metadata,m.availability,m.content_sha256)::text,'UTF8')),'hex'),'' ORDER BY s.id),''),'UTF8')),'hex') AS digest
     FROM source_files s JOIN media_items m ON m.id=s.media_item_id WHERE s.root_id=$1`,[row.root_id]);
   rootHash=result.rows[0]!.digest;roots.set(row.root_id,rootHash);
  }
  const catalogHash=await audiobookCatalogFingerprint(client);
  const revision=createHash('sha256').update(JSON.stringify(['audiobook-review-v2',row.id,row.root_id,row.reason,row.group_keys_hash,row.media_item_id,row.created_at,rootHash,catalogHash])).digest('hex');
  if(page&&revision!==page.revision)throw new AudiobookReviewDecisionError('STALE_REVIEW');
  const sourceOffset=page?.offset??0;
  const scope=reviewScope(row.group_keys),partial=row.group_keys_partial||scope.partial;
  type SourceRow={source_id:string;media_item_id:string;kind:string;aliased:boolean;relative_path:string;path_truncated:boolean;present:boolean;title:string;availability:string;album:string|null;artist:string|null;track_number:string|null;disc_number:string|null;duration:string|null;chapter_count:number|null;truncated:boolean;total:string;metadata:unknown;mapped:boolean;assigned_book_id:string|null;assigned_media_id:string|null};
  const rows=(await client.query<SourceRow>(`SELECT s.id AS source_id,s.media_item_id,left(s.relative_path,4096) AS relative_path,length(s.relative_path)>4096 AS path_truncated,s.present,left(m.title,1024) AS title,m.kind,m.availability,
    CASE WHEN $9::boolean THEN EXISTS(SELECT 1 FROM source_files alias WHERE alias.media_item_id=s.media_item_id AND alias.id<>s.id) ELSE false END AS aliased,
    left(m.metadata->>'album',1024) AS album,left(COALESCE(m.metadata->>'albumartist',m.metadata->>'artist'),1024) AS artist,
    left(m.metadata->>'trackNumber',40) AS track_number,left(m.metadata->>'discNumber',40) AS disc_number,left(m.metadata->>'duration',40) AS duration,
    CASE WHEN jsonb_typeof(m.metadata->'chapters')='array' THEN LEAST(jsonb_array_length(m.metadata->'chapters'),1000) ELSE NULL END AS chapter_count,
    m.metadata->'chapterMarkersTruncated'='true'::jsonb AS truncated,COUNT(*) OVER()::text AS total,
    CASE WHEN octet_length(m.metadata::text)<=262144 THEN m.metadata ELSE NULL END AS metadata,
    EXISTS(SELECT 1 FROM audiobook_chapter_sources cs WHERE cs.media_item_id=s.media_item_id) AS mapped,
    ra.book_id AS assigned_book_id,ra.media_item_id AS assigned_media_id
   FROM source_files s JOIN media_items m ON m.id=s.media_item_id
   LEFT JOIN audiobook_review_assignments ra ON ra.review_id=$7 AND ra.source_id=s.id
   WHERE ${scopeWhere}
   ORDER BY s.relative_path COLLATE "C",s.id LIMIT $6 OFFSET $8`,[row.root_id,scope.files,scope.folders,scope.works,row.media_item_id,sourceLimit+1,row.id,sourceOffset,row.reason==='ambiguous_disc'])).rows;
  const sourceCount=rows.length?Number(rows[0]!.total):0;
  if(page&&(partial||sourceCount<=sourceOffset))throw new AudiobookReviewInputError();
  const nextSourceOffset=!partial&&sourceOffset+sourceLimit<Math.min(sourceCount,sourcePreviewLimit)?sourceOffset+sourceLimit:null;
  const visible=rows.slice(0,sourceLimit),mediaCounts=new Map<string,number>();for(const source of visible)mediaCounts.set(source.media_item_id,(mediaCounts.get(source.media_item_id)??0)+1);
  const sources=visible.map(source=>{
   const metadata=source.metadata&&typeof source.metadata==='object'&&!Array.isArray(source.metadata)?source.metadata as Record<string,unknown>:null;
   const staleAssignment=!!source.assigned_media_id&&source.assigned_media_id!==source.media_item_id;
   const assignedBookId=!staleAssignment?source.assigned_book_id:null;
   const eligible=source.present&&source.availability==='ready'&&!source.mapped&&!source.assigned_media_id&&!source.path_truncated&&validSourcePath(source.relative_path)&&!!metadata&&(mediaCounts.get(source.media_item_id)??0)===1&&segmentsForBookSource({rootId:row.root_id,relativePath:source.relative_path,mediaItemId:source.media_item_id,title:source.title,metadata})!==null;
   return {sourceId:source.source_id,mediaItemId:source.media_item_id,relativePath:source.relative_path,pathTruncated:source.path_truncated,present:source.present,title:source.title,availability:source.availability,album:source.album,artist:source.artist,trackNumber:finiteNumber(source.track_number),discNumber:finiteNumber(source.disc_number),durationSeconds:finiteNumber(source.duration),chapterCount:source.chapter_count,chapterMarkersTruncated:source.truncated===true,eligible,assignedBookId,mappedToBook:source.mapped,staleAssignment};
  });
  const conflictingOwnership=visible.some(source=>source.assigned_media_id!==null&&source.assigned_media_id!==source.media_item_id||source.mapped&&source.assigned_media_id!==source.media_item_id);
  const discFolder=!partial?exactDiscFolder(row,sourceCount):undefined;
  const manualChapterOrder=!!discFolder&&visible.length===sourceCount&&verifyDiscSources(row,discFolder,visible)&&
   !(await client.query('SELECT 1 FROM audiobook_group_aliases WHERE root_id=$1 AND group_key=$2 LIMIT 1',[row.root_id,audiobookGroupAliasKey('folder:'+discFolder)])).rowCount;
  let savedOrderBook:{id:string;title:string}|undefined;
  // This is a link to inspect the preserved order, not an assignment or
  // authorization. Require a complete single-folder scope and a matching
  // stored alias and chapter ownership, rather than guessing from filenames.
  const folder=scope.folders[0];
  if(row.reason==='ambiguous_order'&&!partial&&!page&&row.media_item_id===null&&folder&&
   Array.isArray(row.group_keys)&&row.group_keys.length===1&&sourceCount>0&&sourceCount===visible.length&&
   visible.every(source=>{
    const path=source.relative_path;
    if(source.kind!=='audiobook'||!validSourcePath(path)||!path.startsWith(folder+'/'))return false;
    const relative=path.slice(folder.length+1).split('/');
    return relative.length===1||relative.length===2&&/^(?:disc|disk|cd)[\s._-]*\d+$/i.test(relative[0]??'');
   })){
   const match=await client.query<{id:string;title:string}>(`WITH owners AS (
    SELECT DISTINCT cs.book_id FROM audiobook_chapter_sources cs WHERE cs.media_item_id=ANY($3::uuid[]) LIMIT 2
   )
   SELECT b.id,left(b.title,1024) AS title FROM audiobook_group_aliases a JOIN audiobooks b ON b.id=a.book_id
   WHERE a.root_id=$1 AND a.group_key=$2 AND (SELECT count(*) FROM owners)=1
   AND a.book_id=(SELECT book_id FROM owners LIMIT 1)`,[row.root_id,audiobookGroupAliasKey('folder:'+folder),[...mediaCounts.keys()]]);
   savedOrderBook=match.rows[0];
  }
  const assignmentUnavailableReason=!supportedReasons.has(row.reason)?'REVIEW_UNSUPPORTED':partial||sourceCount>sourceLimit?'REVIEW_PARTIAL':conflictingOwnership?'REVIEW_UNSUPPORTED':!sources.some(source=>source.eligible)?'NO_ELIGIBLE_SOURCES':null;
  return {id:row.id,reason:row.reason.slice(0,128),createdAt:row.created_at,rootId:row.root_id,revision,sourceCount,sourcesTruncated:sourceCount>sourceLimit,sourceMatchingPartial:partial,canAssign:assignmentUnavailableReason===null,assignmentUnavailableReason,sources,sourceOffset,nextSourceOffset,...(savedOrderBook?{savedOrderBook}:{}),...(manualChapterOrder?{manualChapterOrder:true as const}:{}),canPreviewGrouping:manualChapterOrder||(supportedReasons.has(row.reason)||!!exactLargeFolder(row,sourceCount))&&!partial&&(sourceCount>sourceLimit||conflictingOwnership&&sources.some(source=>source.eligible))&&sourceCount<=sourcePreviewLimit};
 }
}
