import type {Pool} from 'pg';
import type {AudiobookEditionCredits} from './edition-credits.js';
import {mediaTypeForExtension} from '../media/format-policy.js';

import {bookHasPlayableChapter,playableSourceExtensionSql} from './book-playability.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export interface BookProgress {chapterId:string;positionMs:number;completed:boolean;revision:number}
export interface BookSummary {id:string;title:string;author:string|null;chapterCount:number;progress:BookProgress|null}
export interface BookChapter {id:string;title:string;mediaItemId:string|null;mimeType:string|null;available:boolean;startMs:number;endMs:number|null}
export interface BookCredits {author?:string;narrator?:string;publisher?:string;series?:string;seriesPosition?:string}
export interface BookDetail extends BookSummary {chapters:BookChapter[];bookCredits?:BookCredits}
type BookRow={id:string;title:string;author:string|null;sort_key:string;chapter_count:number;chapter_id:string|null;position_ms:string|null;completed:boolean|null;revision:string|null};
function progress(row:BookRow):BookProgress|null {
 if(!row.chapter_id||row.position_ms===null)return null;
 const position=Number(row.position_ms),revision=Number(row.revision);if(!Number.isSafeInteger(position)||position<0||row.revision===null||!Number.isSafeInteger(revision)||revision<0)return null;
 return {chapterId:row.chapter_id,positionMs:position,completed:row.completed===true,revision};
}
function summary(row:BookRow):BookSummary{return {id:row.id,title:row.title,author:row.author,chapterCount:Number(row.chapter_count),progress:progress(row)};}
function cursorEncode(query:string,row:BookRow){return Buffer.from(JSON.stringify({query,key:row.sort_key,id:row.id})).toString('base64url');}
function cursorDecode(cursor:string,query:string):{key:string;id:string}{
 try{
  if(cursor.length>4096||!/^[A-Za-z0-9_-]+$/.test(cursor))throw Error();
  const bytes=Buffer.from(cursor,'base64url');if(bytes.toString('base64url')!==cursor)throw Error();
  const parsed:unknown=JSON.parse(bytes.toString('utf8'));
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error();
  const v=parsed as Record<string,unknown>;
  if(Object.keys(v).sort().join()!=='id,key,query'||v.query!==query||typeof v.key!=='string'||v.key.length>1024||v.key.includes('\0')||typeof v.id!=='string'||!uuid.test(v.id))throw Error();
  return {key:v.key,id:v.id};
 }catch{throw Error('INVALID_INPUT');}
}

/** Shares book metadata while every progress join is scoped to the caller. */
export class AudiobookBrowseRepository {
 constructor(private readonly database:Pool,private readonly configuredRootIds:readonly string[],private readonly exposeBookCredits=false,private readonly editionCredits?:Pick<AudiobookEditionCredits,'visible'>){}
 async list(profileId:string,options:{limit:number;query?:string;cursor?:string}):Promise<{items:BookSummary[];nextCursor:string|null}>{
  if(!Number.isInteger(options.limit)||options.limit<1||options.limit>100||options.query!==undefined&&(typeof options.query!=='string'||options.query.length>200||options.query.includes('\0')))throw Error('INVALID_INPUT');
  const query=options.query?.trim()??'',cursor=options.cursor===undefined?null:cursorDecode(options.cursor,query);
  const result=await this.database.query<BookRow>(`SELECT b.id,b.effective_title AS title,b.effective_author AS author,left(lower(b.effective_title),256) AS sort_key,
   (SELECT count(*)::integer FROM audiobook_chapters c WHERE c.book_id=b.id) AS chapter_count,
   p.chapter_id,p.position_ms,p.completed,p.revision::text AS revision FROM audiobooks b
   LEFT JOIN audiobook_progress p ON p.book_id=b.id AND p.profile_id=$1
   WHERE ($2='' OR position(lower($2) in lower(b.effective_title||' '||coalesce(b.effective_author,'')))>0)
     AND ${bookHasPlayableChapter('b.id','$6')}
     AND ($3::text IS NULL OR (left(lower(b.effective_title),256) COLLATE "C",b.id)>($3::text COLLATE "C",$4::uuid))
   ORDER BY left(lower(b.effective_title),256) COLLATE "C",b.id LIMIT $5`,[profileId,query,cursor?.key??null,cursor?.id??null,options.limit+1,this.configuredRootIds]);
  const rows=result.rows.slice(0,options.limit);
  return {items:rows.map(summary),nextCursor:result.rows.length>options.limit&&rows.length?cursorEncode(query,rows[rows.length-1]!):null};
 }
 async get(profileId:string,bookId:string):Promise<BookDetail|null>{
  if(!uuid.test(bookId))throw Error('INVALID_INPUT');
  const authorProof=this.exposeBookCredits ? `,(SELECT m.value FROM manual_metadata_overrides m
    WHERE m.kind='book' AND m.field='author' AND m.book_id=b.id AND m.provider_candidate_id IS NULL
      AND m.value=b.effective_author) AS author_credit` : '';
  const result=await this.database.query<BookRow&{author_credit?:string|null}>(`SELECT b.id,b.effective_title AS title,b.effective_author AS author,lower(b.effective_title) AS sort_key,
   (SELECT count(*)::integer FROM audiobook_chapters c WHERE c.book_id=b.id) AS chapter_count,
   p.chapter_id,p.position_ms,p.completed,p.revision::text AS revision${authorProof} FROM audiobooks b
   LEFT JOIN audiobook_progress p ON p.book_id=b.id AND p.profile_id=$1 WHERE b.id=$2`,[profileId,bookId]);
  const book=result.rows[0];if(!book)return null;
  const chapters=await this.database.query<{id:string;title:string;media_id:string|null;source_ext:string|null;available:boolean|null;start_offset:string|null;end_offset:string|null;sample_rate:number|null}>(`SELECT c.id,c.effective_title AS title,s.media_id,s.source_ext,s.available,s.start_offset,s.end_offset,s.sample_rate
   FROM audiobook_chapters c LEFT JOIN LATERAL (
    SELECT cs.media_item_id AS media_id,cs.start_sample_offset::text AS start_offset,cs.end_sample_offset::text AS end_offset,cs.sample_rate,
      f.source_ext,(m.availability='ready' AND f.source_count>0) AS available
    FROM audiobook_chapter_sources cs JOIN media_items m ON m.id=cs.media_item_id
    LEFT JOIN LATERAL (
      SELECT count(*) AS source_count,CASE WHEN count(DISTINCT lower(substring(f.relative_path from '[.][^./]+$')))=1
        THEN min(lower(substring(f.relative_path from '[.][^./]+$'))) ELSE NULL END AS source_ext
      FROM source_files f WHERE f.media_item_id=m.id AND f.present AND f.root_id=ANY($2::text[])
       AND ${playableSourceExtensionSql('f.relative_path')}
    ) f ON true
    WHERE cs.chapter_id=c.id
    ORDER BY available DESC,cs.media_item_id LIMIT 1
   ) s ON true WHERE c.book_id=$1 ORDER BY c.sort_order,c.id`,[bookId,this.configuredRootIds]);
  const mapped=chapters.rows.map(row=>{
   const start=Number(row.start_offset??0),end=row.end_offset===null?null:Number(row.end_offset),rate=row.sample_rate;
   const validStart=Number.isSafeInteger(start)&&start>=0,validEnd=end===null||Number.isSafeInteger(end)&&end>start;
   const validRate=typeof rate==='number'&&Number.isSafeInteger(rate)&&rate>0&&rate<=768000;
   const canTime=validStart&&validEnd&&(start===0&&end===null||validRate);
   const ms=(offset:number)=>{const value=(BigInt(offset)*1000n+BigInt(rate as number)/2n)/BigInt(rate as number);return value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):null;};
   const calculatedStart=start===0?0:canTime?ms(start):null,calculatedEnd=end!==null&&canTime?ms(end):null;
   const safeTime=calculatedStart!==null&&(end===null||calculatedEnd!==null&&calculatedEnd>calculatedStart);
   const extension=row.source_ext;
   return {id:row.id,title:row.title,mediaItemId:row.media_id,mimeType:extension?mediaTypeForExtension(extension):null,available:row.available===true&&canTime&&safeTime,startMs:calculatedStart??0,endMs:calculatedEnd};
  });
  const author=book.author_credit?.trim();
  const edition=await this.editionCredits?.visible(bookId).catch(()=>undefined);
  const bookCredits:BookCredits={...edition,...(author&&!/[\p{Cc}\p{Cf}]/u.test(author)?{author}:{})};
  return {...summary(book),chapters:mapped,...(Object.keys(bookCredits).length?{bookCredits}:{})};
 }
}
