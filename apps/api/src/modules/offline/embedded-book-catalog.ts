import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {maxOfflineBookParts} from './book-part-mapping.js';

type Base={chapterId:string;mediaId:string;sourceHash:string};
export type EmbeddedPart=Base&{kind:'embedded';rate:number;start:number;end:number|null};
export type BookPart=EmbeddedPart|(Base&{kind:'whole_file'});
export type EmbeddedBook={bookId:string;revision:string;parts:BookPart[]};
type SourceRow={mediaId:string;kind:string;rate:number|null;start:string;end:string|null;hash:string|null;present:boolean};
const digest=/^[a-f0-9]{64}$/;
const sample=(value:unknown):number|null=>typeof value==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(value)&&Number.isSafeInteger(Number(value))?Number(value):null;

export class EmbeddedBookCatalog {
 constructor(private readonly database:Pool,private readonly rootIds:readonly string[]){}
 async get(bookId:string):Promise<EmbeddedBook|null>{
  const {rows}=await this.database.query<{id:string;sources:SourceRow[]}>(`
   SELECT c.id,ARRAY(
    SELECT jsonb_build_object('mediaId',m.id,'kind',s.segment_kind,'rate',s.sample_rate,
     'start',s.start_sample_offset::text,'end',s.end_sample_offset::text,'hash',m.content_sha256,
     'present',m.kind='audiobook' AND m.availability='ready' AND EXISTS(
      SELECT 1 FROM source_files f WHERE f.media_item_id=m.id AND f.root_id=ANY($3::text[])
       AND f.present IS TRUE AND f.content_hash=m.content_sha256
       AND (s.segment_kind<>'embedded' OR lower(substring(f.relative_path from '[.][^./]+$')) IN ('.m4b','.m4a','.mp3'))
     ))
    FROM audiobook_chapter_sources s JOIN media_items m ON m.id=s.media_item_id
    WHERE s.book_id=c.book_id AND s.chapter_id=c.id LIMIT 2
   ) AS sources
   FROM audiobook_chapters c WHERE c.book_id=$1 ORDER BY c.sort_order,c.id LIMIT $2
  `,[bookId,maxOfflineBookParts+1,this.rootIds]);
  if(!rows.length||rows.length>maxOfflineBookParts)return null;
  const parts:BookPart[]=[];
  const last=new Map<string,EmbeddedPart>();
  for(const row of rows){
   const source=row.sources[0];
   if(row.sources.length!==1||!source?.present||!source.hash||!digest.test(source.hash))return null;
   const base={chapterId:row.id,mediaId:source.mediaId,sourceHash:source.hash};
   if(source.kind==='whole_file'){parts.push({...base,kind:'whole_file'});continue;}
   if(source.kind!=='embedded'||source.rate===null||!Number.isInteger(source.rate)||source.rate<8000||source.rate>384000)return null;
   const start=sample(source.start),end=source.end===null?null:sample(source.end);
   if(start===null||source.end!==null&&end===null||end!==null&&end<=start)return null;
   const prev=last.get(source.mediaId);
   if(prev&&(prev.rate!==source.rate||prev.end===null||prev.end>start))return null;
   const part:EmbeddedPart={...base,kind:'embedded',rate:source.rate,start,end};
   parts.push(part);last.set(source.mediaId,part);
  }

  const revision=createHash('sha256').update(JSON.stringify(['mp3-96k-48000-stereo-group-v2',bookId,parts])).digest('hex');
  return {bookId,revision,parts};
 }
}
